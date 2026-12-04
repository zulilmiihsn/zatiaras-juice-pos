import type jsPDF from 'jspdf';
import type { CellInput } from 'jspdf-autotable';
import { formatRupiah } from '$lib/utils/currency';
import type { BukuKasRecord, LaporanSummary } from '$lib/types/laporan';
import type { ReportGroups } from '$lib/utils/reportGrouping';

export type TableRow = CellInput[];

export interface JsPdfWithAutoTable {
	lastAutoTable?: { finalY: number };
	internal?: {
		getNumberOfPages?: () => number;
		[key: string]: unknown;
	};
}

export const PDF_COLORS = {
	dark: [17, 24, 39] as [number, number, number],
	muted: [75, 85, 99] as [number, number, number],
	negative: [185, 28, 28] as [number, number, number]
};

export const BASE_HEAD_STYLES = {
	fillColor: false as const,
	textColor: PDF_COLORS.dark,
	fontStyle: 'bold' as const,
	fontSize: 7.5,
	cellPadding: { top: 2.2, bottom: 2.2, left: 1.5, right: 1.5 },
	lineWidth: { top: 0.3, bottom: 0.3 },
	lineColor: [31, 41, 55] as [number, number, number]
};

export const BASE_BODY_STYLES = {
	fontSize: 7.5,
	textColor: PDF_COLORS.dark,
	cellPadding: { top: 1.8, bottom: 1.8, left: 1.5, right: 1.5 },
	lineWidth: { bottom: 0.1 },
	lineColor: [243, 244, 246] as [number, number, number]
};

export function getAutoTableFinalY(doc: jsPDF, fallbackY = 0): number {
	const docWithTable = doc as unknown as JsPdfWithAutoTable;
	return docWithTable.lastAutoTable?.finalY ?? fallbackY;
}

export function getTotalPdfPages(doc: jsPDF): number {
	const docWithTable = doc as unknown as JsPdfWithAutoTable;
	return typeof docWithTable.internal?.getNumberOfPages === 'function'
		? docWithTable.internal.getNumberOfPages()
		: 1;
}

/** Mengekstrak teks sel pertama untuk mengecek tipe baris (Subtotal / Total / Label) */
export function getRowFirstCellText(data: { row: { raw: unknown } }): string {
	if (Array.isArray(data.row.raw)) {
		const first = data.row.raw[0];
		if (typeof first === 'object' && first !== null && 'content' in first) {
			return String((first as { content: unknown }).content ?? '');
		}
		return String(first ?? '');
	}
	return '';
}

/** Mengelompokkan transaksi berdasarkan nama item/keterangan */
export function groupRecordsByName(
	records: BukuKasRecord[]
): { name: string; tunai: number; qris: number; total: number }[] {
	const map = new Map<string, { tunai: number; qris: number; total: number }>();
	for (const r of records) {
		const name = (r.deskripsi?.trim() || r.catatan?.trim() || r.nama?.trim() || 'Lain-lain').trim();
		const nom = Number(r.nominal || 0);
		const isTunai =
			String(r.metode_bayar || '')
				.trim()
				.toLowerCase() === 'tunai';

		const cur = map.get(name) || { tunai: 0, qris: 0, total: 0 };
		if (isTunai) {
			cur.tunai += nom;
		} else {
			cur.qris += nom;
		}
		cur.total += nom;
		map.set(name, cur);
	}
	return Array.from(map.entries())
		.map(([name, data]) => ({ name, ...data }))
		.sort((a, b) => b.total - a.total);
}

export interface CashFlowSectionParams {
	titleA: string;
	emptyTextA: string;
	recordsTunaiA: BukuKasRecord[];
	recordsQrisA: BukuKasRecord[];
	subtotalLabelA: string;
	titleB: string;
	emptyTextB: string;
	recordsTunaiB: BukuKasRecord[];
	recordsQrisB: BukuKasRecord[];
	subtotalLabelB: string;
	grandTotalTunai: number;
	grandTotalQris: number;
	grandTotalNominal: number;
	grandTotalLabel: string;
	colDark: [number, number, number];
	colMuted: [number, number, number];
}

function appendCashFlowSubSection(
	rows: TableRow[],
	title: string,
	emptyText: string,
	recordsTunai: BukuKasRecord[],
	recordsQris: BukuKasRecord[],
	subtotalLabel: string,
	grandTotalNominal: number,
	colDark: [number, number, number],
	colMuted: [number, number, number]
): void {
	rows.push([
		{
			content: title,
			colSpan: 5,
			styles: {
				fontStyle: 'bold',
				textColor: colDark,
				fontSize: 7.5
			}
		}
	]);

	const grouped = groupRecordsByName([...recordsTunai, ...recordsQris]);
	const tunai = recordsTunai.reduce((sum, r) => sum + Number(r.nominal || 0), 0);
	const qris = recordsQris.reduce((sum, r) => sum + Number(r.nominal || 0), 0);
	const total = tunai + qris;

	if (grouped.length === 0) {
		rows.push([
			{
				content: emptyText,
				colSpan: 5,
				styles: { fontStyle: 'italic', halign: 'center', textColor: colMuted, fontSize: 7 }
			}
		]);
	} else {
		grouped.forEach((item) => {
			const percent =
				grandTotalNominal > 0 ? `${((item.total / grandTotalNominal) * 100).toFixed(1)}%` : '0.0%';
			rows.push([
				`  • ${item.name}`,
				`Rp ${formatRupiah(item.tunai)}`,
				`Rp ${formatRupiah(item.qris)}`,
				`Rp ${formatRupiah(item.total)}`,
				percent
			]);
		});
	}

	rows.push([
		subtotalLabel,
		`Rp ${formatRupiah(tunai)}`,
		`Rp ${formatRupiah(qris)}`,
		`Rp ${formatRupiah(total)}`,
		grandTotalNominal > 0 ? `${((total / grandTotalNominal) * 100).toFixed(1)}%` : '0.0%'
	]);
}

/** Builder baris tabel arus kas 2-level (Usaha & Lain-lain) - Prinsip DRY */
export function buildCashFlowSectionRows(params: CashFlowSectionParams): TableRow[] {
	const rows: TableRow[] = [];
	appendCashFlowSubSection(
		rows,
		params.titleA,
		params.emptyTextA,
		params.recordsTunaiA,
		params.recordsQrisA,
		params.subtotalLabelA,
		params.grandTotalNominal,
		params.colDark,
		params.colMuted
	);
	appendCashFlowSubSection(
		rows,
		params.titleB,
		params.emptyTextB,
		params.recordsTunaiB,
		params.recordsQrisB,
		params.subtotalLabelB,
		params.grandTotalNominal,
		params.colDark,
		params.colMuted
	);
	rows.push([
		params.grandTotalLabel,
		`Rp ${formatRupiah(params.grandTotalTunai)}`,
		`Rp ${formatRupiah(params.grandTotalQris)}`,
		`Rp ${formatRupiah(params.grandTotalNominal)}`,
		'100.0%'
	]);
	return rows;
}

export function buildProfitLossSummaryRows(
	reportGroups: ReportGroups,
	summary: LaporanSummary,
	labaKotor: number,
	pajak: number,
	labaBersih: number
): TableRow[] {
	const tunaiMasukTotal = reportGroups.totalTunaiPemasukan;
	const qrisMasukTotal = reportGroups.totalQrisPemasukan;
	const tunaiKeluarTotal = reportGroups.totalTunaiPengeluaran;
	const qrisKeluarTotal = reportGroups.totalQrisPengeluaran;

	const summaryRows: TableRow[] = [
		[
			'Total Penerimaan Kas (A)',
			`Rp ${formatRupiah(tunaiMasukTotal)}`,
			`Rp ${formatRupiah(qrisMasukTotal)}`,
			`Rp ${formatRupiah(tunaiMasukTotal + qrisMasukTotal)}`
		],
		[
			'Total Pengeluaran Kas (B)',
			`Rp ${formatRupiah(tunaiKeluarTotal)}`,
			`Rp ${formatRupiah(qrisKeluarTotal)}`,
			`Rp ${formatRupiah(tunaiKeluarTotal + qrisKeluarTotal)}`
		],
		[
			'Laba (Rugi) Kotor (A - B)',
			`Rp ${formatRupiah(tunaiMasukTotal - tunaiKeluarTotal)}`,
			`Rp ${formatRupiah(qrisMasukTotal - qrisKeluarTotal)}`,
			`Rp ${formatRupiah(labaKotor)}`
		],
		[
			'Hasil Kas Periode (bersih per metode)',
			`Rp ${formatRupiah(reportGroups.netTunai)}`,
			`Rp ${formatRupiah(reportGroups.netNonTunai)}`,
			`Rp ${formatRupiah(reportGroups.netTotal)}`
		],
		[
			summary?.taxLabel
				? `Simulasi Pajak non-kas (${summary.taxLabel})`
				: 'Simulasi Pajak non-kas (0,5%)',
			'-',
			'-',
			`Rp ${formatRupiah(pajak)}`
		]
	];

	if (summary?.taxBreakdown && summary.taxBreakdown.length > 1) {
		summary.taxBreakdown.forEach((tb) => {
			summaryRows.push([
				`  • ${tb.nama} (${tb.persentase}%)`,
				'-',
				'-',
				`Rp ${formatRupiah(tb.nominal)}`
			]);
		});
	}

	summaryRows.push(['Estimasi Setelah Simulasi Pajak', '-', '-', `Rp ${formatRupiah(labaBersih)}`]);
	return summaryRows;
}

export function buildLedgerTransactionRows(transactions: BukuKasRecord[]): TableRow[] {
	return transactions.map((t) => {
		const dateStr = t.waktu || t.created_at || '';
		const formattedDate = dateStr
			? new Date(dateStr).toLocaleString('id-ID', {
					day: '2-digit',
					month: '2-digit',
					year: '2-digit',
					hour: '2-digit',
					minute: '2-digit'
				})
			: '-';

		const isIncome = t.tipe === 'in';
		const tipeText = isIncome ? 'MASUK' : 'KELUAR';
		const kategoriText =
			t.jenis === 'pendapatan_usaha'
				? 'Pendapatan Usaha'
				: t.jenis === 'beban_usaha'
					? 'Beban Usaha'
					: 'Lain-lain';

		const deskripsi =
			t.catatan ||
			t.deskripsi ||
			t.nama ||
			(isIncome ? 'Penjualan POS' : 'Pengeluaran Operasional');
		const metode = (t.metode_bayar || 'Tunai').toUpperCase();
		const nominal = `Rp ${formatRupiah(Number(t.nominal || 0))}`;

		return [formattedDate, tipeText, kategoriText, deskripsi, metode, nominal];
	});
}
