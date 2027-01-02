import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateLaporanPdf } from '$lib/services/reportPdfExport';
import { groupReportTransactions } from '$lib/utils/reportGrouping';
import {
	PDF_COLORS,
	buildCashFlowSectionRows,
	buildLedgerTransactionRows,
	buildProfitLossSummaryRows,
	getRowFirstCellText,
	groupRecordsByName
} from '$lib/services/reportPdfTables';
import type { BukuKasRecord } from '$lib/types/laporan';

function record(
	id: string,
	tipe: BukuKasRecord['tipe'],
	jenis: BukuKasRecord['jenis'],
	metode_bayar: BukuKasRecord['metode_bayar'],
	nominal: number
): BukuKasRecord {
	return {
		id,
		tipe,
		jenis,
		metode_bayar,
		nominal,
		created_at: '2026-06-29T00:00:00.000Z'
	};
}

function legacyGroup(records: BukuKasRecord[]) {
	const normalizeJenis = (item: BukuKasRecord) => {
		const jenis = String(item.jenis || '')
			.trim()
			.toLowerCase();
		if (jenis === 'pendapatan_usaha' || jenis === 'beban_usaha' || jenis === 'lainnya') {
			return jenis;
		}
		return item.tipe === 'out' ? 'beban_usaha' : 'pendapatan_usaha';
	};
	const isCash = (item: BukuKasRecord) =>
		String(item.metode_bayar || '')
			.trim()
			.toLowerCase() === 'tunai';
	const pemasukanUsaha = records.filter(
		(item) => item.tipe === 'in' && normalizeJenis(item) === 'pendapatan_usaha'
	);
	const pemasukanLain = records.filter(
		(item) => item.tipe === 'in' && normalizeJenis(item) === 'lainnya'
	);
	const bebanUsaha = records.filter(
		(item) => item.tipe === 'out' && normalizeJenis(item) === 'beban_usaha'
	);
	const bebanLain = records.filter(
		(item) => item.tipe === 'out' && normalizeJenis(item) === 'lainnya'
	);
	const all = [...pemasukanUsaha, ...pemasukanLain, ...bebanUsaha, ...bebanLain];
	const income = [...pemasukanUsaha, ...pemasukanLain];
	const expense = [...bebanUsaha, ...bebanLain];
	const sum = (items: BukuKasRecord[]) =>
		items.reduce((total, item) => total + (item.nominal || 0), 0);

	return {
		pemasukanUsahaQris: pemasukanUsaha.filter((item) => !isCash(item)),
		pemasukanUsahaTunai: pemasukanUsaha.filter(isCash),
		pemasukanLainQris: pemasukanLain.filter((item) => !isCash(item)),
		pemasukanLainTunai: pemasukanLain.filter(isCash),
		bebanUsahaQris: bebanUsaha.filter((item) => !isCash(item)),
		bebanUsahaTunai: bebanUsaha.filter(isCash),
		bebanLainQris: bebanLain.filter((item) => !isCash(item)),
		bebanLainTunai: bebanLain.filter(isCash),
		totalQrisAll: sum(all.filter((item) => !isCash(item))),
		totalTunaiAll: sum(all.filter(isCash)),
		totalQrisPemasukan: sum(income.filter((item) => !isCash(item))),
		totalTunaiPemasukan: sum(income.filter(isCash)),
		totalQrisPengeluaran: sum(expense.filter((item) => !isCash(item))),
		totalTunaiPengeluaran: sum(expense.filter(isCash))
	};
}

function netOf(groups: {
	totalTunaiPemasukan: number;
	totalTunaiPengeluaran: number;
	totalQrisPemasukan: number;
	totalQrisPengeluaran: number;
}) {
	const netTunai = groups.totalTunaiPemasukan - groups.totalTunaiPengeluaran;
	const netNonTunai = groups.totalQrisPemasukan - groups.totalQrisPengeluaran;
	return { netTunai, netNonTunai, netTotal: netTunai + netNonTunai };
}

const fixture: BukuKasRecord[] = [
	record('income-business-cash', 'in', 'pendapatan_usaha', 'tunai', 10_000),
	record('income-business-qris', 'in', 'pendapatan_usaha', 'qris', 20_000),
	record('income-other-cash', 'in', 'lainnya', 'tunai', 3_000),
	record('income-other-noncash', 'in', 'lainnya', 'non-tunai', 4_000),
	record('expense-business-cash', 'out', 'beban_usaha', 'tunai', 5_000),
	record('expense-business-qris', 'out', 'beban_usaha', 'qris', 6_000),
	record('expense-other-cash', 'out', 'lainnya', 'tunai', 7_000),
	record('expense-other-noncash', 'out', 'lainnya', 'non-tunai', 8_000),
	{ ...record('legacy-income', 'in', 'lainnya', 'qris', 9_000), jenis: 'legacy' as never },
	{ ...record('legacy-expense', 'out', 'lainnya', 'tunai', 11_000), jenis: 'legacy' as never },
	record('excluded-income-expense-kind', 'in', 'beban_usaha', 'tunai', 12_000),
	record('excluded-expense-income-kind', 'out', 'pendapatan_usaha', 'qris', 13_000)
];

assert.deepEqual(groupReportTransactions(fixture), {
	...legacyGroup(fixture),
	...netOf(legacyGroup(fixture))
});
// 100rb masuk / 30rb keluar tunai, tax 0 -> kas 70rb (bukan 130rb volume).
{
	const g = groupReportTransactions([
		record('in1', 'in', 'pendapatan_usaha', 'tunai', 100_000),
		record('out1', 'out', 'beban_usaha', 'tunai', 30_000)
	]);
	assert.equal(g.netTunai, 70_000);
	assert.equal(g.netTotal, 70_000);
}

// reportPdfTables: grouping, cash flow section rows, summary rows, and ledger rows.
{
	const grouped = groupRecordsByName([
		{ ...record('1', 'in', 'pendapatan_usaha', 'tunai', 15_000), deskripsi: 'Jus Alpukat' },
		{ ...record('2', 'in', 'pendapatan_usaha', 'qris', 25_000), deskripsi: 'Jus Alpukat' },
		{ ...record('3', 'in', 'pendapatan_usaha', 'tunai', 10_000), catatan: 'Jus Jeruk' }
	]);
	assert.deepEqual(grouped, [
		{ name: 'Jus Alpukat', tunai: 15_000, qris: 25_000, total: 40_000 },
		{ name: 'Jus Jeruk', tunai: 10_000, qris: 0, total: 10_000 }
	]);

	const cashRows = buildCashFlowSectionRows({
		titleA: 'A. Pendapatan',
		emptyTextA: 'Kosong A',
		recordsTunaiA: [
			{ ...record('1', 'in', 'pendapatan_usaha', 'tunai', 15_000), deskripsi: 'Jus Alpukat' }
		],
		recordsQrisA: [
			{ ...record('2', 'in', 'pendapatan_usaha', 'qris', 25_000), deskripsi: 'Jus Alpukat' }
		],
		subtotalLabelA: 'Subtotal A',
		titleB: 'B. Lainnya',
		emptyTextB: 'Kosong B',
		recordsTunaiB: [],
		recordsQrisB: [],
		subtotalLabelB: 'Subtotal B',
		grandTotalTunai: 15_000,
		grandTotalQris: 25_000,
		grandTotalNominal: 40_000,
		grandTotalLabel: 'TOTAL',
		colDark: PDF_COLORS.dark,
		colMuted: PDF_COLORS.muted
	});
	assert.equal(getRowFirstCellText({ row: { raw: cashRows[0] } }), 'A. Pendapatan');
	assert.equal(getRowFirstCellText({ row: { raw: cashRows[1] } }), '  • Jus Alpukat');
	assert.equal(getRowFirstCellText({ row: { raw: cashRows[2] } }), 'Subtotal A');
	assert.equal(getRowFirstCellText({ row: { raw: cashRows[4] } }), 'Kosong B');
	assert.equal(getRowFirstCellText({ row: { raw: cashRows[6] } }), 'TOTAL');

	const groups = groupReportTransactions([
		record('1', 'in', 'pendapatan_usaha', 'tunai', 100_000),
		record('2', 'out', 'beban_usaha', 'qris', 30_000)
	]);
	const summaryRows = buildProfitLossSummaryRows(
		groups,
		{
			pendapatan: 100_000,
			pengeluaran: 30_000,
			saldo: 69_500,
			labaKotor: 70_000,
			pajak: 500,
			labaBersih: 69_500,
			taxLabel: 'PPh Final 0,5%'
		},
		70_000,
		500,
		69_500
	);
	assert.equal(summaryRows[0][0], 'Total Penerimaan Kas (A)');
	assert.equal(summaryRows[summaryRows.length - 1][0], 'Estimasi Setelah Simulasi Pajak');

	const ledgerRows = buildLedgerTransactionRows([
		{
			...record('1', 'out', 'beban_usaha', 'tunai', 12_500),
			waktu: '2026-06-29T01:00:00.000Z',
			deskripsi: 'Es batu'
		}
	]);
	assert.equal(ledgerRows.length, 1);
	assert.equal(ledgerRows[0][1], 'KELUAR');
	assert.equal(ledgerRows[0][2], 'Beban Usaha');
	assert.equal(ledgerRows[0][3], 'Es batu');
	assert.equal(ledgerRows[0][4], 'TUNAI');
}
console.log('Report grouping one-pass output matches legacy filters.');

// PDF sungguhan: laporan panjang tetap memuat semua transaksi dan total yang sama dengan ringkasan.
const startDir = process.cwd();
const pdfDir = mkdtempSync(join(tmpdir(), 'zatiaras-pdf-'));
try {
	process.chdir(pdfDir);
	const many = Array.from({ length: 120 }, (_, index) => ({
		...record(`pdf-${index}`, 'in', 'pendapatan_usaha', 'tunai', 10_000),
		waktu: '2027-01-01T03:00:00.000Z',
		deskripsi: `Transaksi-${index}-akhir`
	}));
	generateLaporanPdf({
		branchName: 'samarinda',
		startDate: '2027-01-01',
		endDate: '2027-01-02',
		summary: {
			pendapatan: 1_200_000,
			pengeluaran: 0,
			labaKotor: 1_200_000,
			pajak: 6_000,
			labaBersih: 1_194_000,
			saldo: 1_194_000
		},
		reportGroups: groupReportTransactions(many),
		transactions: many
	});
	const files = readdirSync(pdfDir);
	assert.equal(files.length, 1);
	assert.match(files[0], /\.pdf$/);
	const pdf = readFileSync(join(pdfDir, files[0]), 'latin1');
	assert.ok(pdf.startsWith('%PDF-'));
	assert.ok((pdf.match(/\/Type \/Page\b/g) ?? []).length > 1, 'long report spans pages');
	assert.ok(pdf.includes('1.194.000'), 'net profit matches the summary');
	for (const index of [0, 60, 119]) assert.ok(pdf.includes(`Transaksi-${index}-akhir`));
} finally {
	process.chdir(startDir);
	rmSync(pdfDir, { recursive: true, force: true });
}
console.log('report PDF export passed');
