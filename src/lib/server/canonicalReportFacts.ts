import type { BranchId } from '$lib/server/branchResolver';
import type { D1Database } from '@cloudflare/workers-types';

/** Nama produk laporan: varian ukuran digabung (laporan, dashboard, konteks AI). */
export function canonicalProductName(name: unknown, fallback = 'Item'): string {
	return String(name || fallback)
		.replace(/\s*\((?:Jumbo|Reguler)\)/gi, '')
		.trim();
}

// Aturan kanonik tunggal: baris buku_kas manual (bukan POS) dan tanggal WITA-nya.
// POS dibaca dari ringkasan harian, yang bertahan setelah transaksi diarsipkan.
// Samakan predikat dan ekspresi tanggal dengan indeks parsial idx_buku_kas_manual_wita (0059).
export const MANUAL_ROW = "coalesce(sumber, '') <> 'pos'";
export const MANUAL_WITA_DATE = "date(datetime(waktu, '+8 hours'))";

export interface CanonicalFacts {
	/** Per hari: transaksi = POS + pemasukan usaha manual (aktif + arsip). */
	daily: Array<{
		tanggal: string;
		pemasukan: number;
		pengeluaran: number;
		transaksi: number;
		posTunai: number;
		posNonTunai: number;
	}>;
	/** Pemasukan manual (aktif + arsip) per bulan x metode bayar mentah. */
	manualPayments: Array<{ bulan: string; metode: string | null; nominal: number }>;
	/** Produk POS per bulan x nama mentah (aktif + terarsip). */
	products: Array<{ bulan: string; nama: string; totalTerjual: number; totalPendapatan: number }>;
}

export interface CanonicalPeriodRows {
	posDays: Array<{
		tanggal: string;
		penjualan_kotor: number;
		jumlah_transaksi: number;
		penjualan_tunai: number;
		penjualan_nontunai: number;
	}>;
	productMonths: Array<{
		bulan: string;
		nama_produk: string;
		totalTerjual: number;
		totalPendapatan: number;
		cash: number;
		non_cash: number;
	}>;
	manualRows: Array<Record<string, unknown> & { tanggal_wita?: string }>;
	archivedManualRows: Array<Record<string, unknown>>;
}

/**
 * Muat baris kanonik periode satu kali per tabel (ringkasan POS harian,
 * produk harian, buku_kas manual, ringkasan kas arsip) untuk dipakai bersama
 * oleh buildCanonicalFacts dan buildLaporanAggregate tanpa scan ganda.
 */
export async function loadCanonicalPeriodRows(
	rawDb: D1Database,
	branch: BranchId,
	startDate: string,
	endDate: string
): Promise<CanonicalPeriodRows> {
	const [posResult, productResult, manualResult, archivedManualResult] = await Promise.all([
		rawDb
			.prepare(
				`SELECT tanggal_penjualan AS tanggal,
					COALESCE(penjualan_kotor, 0) AS penjualan_kotor,
					COALESCE(jumlah_transaksi, 0) AS jumlah_transaksi,
					COALESCE(penjualan_tunai, 0) AS penjualan_tunai,
					COALESCE(penjualan_nontunai, 0) AS penjualan_nontunai
				 FROM ringkasan_penjualan_harian
				 WHERE cabang_id = ? AND tanggal_penjualan >= ? AND tanggal_penjualan <= ?
				 ORDER BY tanggal_penjualan ASC`
			)
			.bind(branch, startDate, endDate)
			.all() as Promise<{ results?: CanonicalPeriodRows['posDays'] }>,
		rawDb
			.prepare(
				`SELECT substr(tanggal_penjualan, 1, 7) AS bulan,
					nama_produk,
					COALESCE(SUM(jumlah), 0) AS totalTerjual,
					COALESCE(SUM(penjualan_kotor), 0) AS totalPendapatan,
					COALESCE(SUM(penjualan_tunai), 0) AS cash,
					COALESCE(SUM(penjualan_nontunai), 0) AS non_cash
				 FROM penjualan_produk_harian
				 WHERE cabang_id = ? AND tanggal_penjualan >= ? AND tanggal_penjualan <= ?
				 GROUP BY 1, nama_produk`
			)
			.bind(branch, startDate, endDate)
			.all() as Promise<{ results?: CanonicalPeriodRows['productMonths'] }>,
		rawDb
			.prepare(
				`SELECT id, transaction_id, waktu, sumber, tipe, jenis, nominal,
					deskripsi, metode_bayar, nama_pelanggan,
					${MANUAL_WITA_DATE} AS tanggal_wita
				 FROM buku_kas
				 WHERE cabang_id = ?
					AND ${MANUAL_ROW}
					AND ${MANUAL_WITA_DATE} >= ?
					AND ${MANUAL_WITA_DATE} <= ?
				 ORDER BY waktu DESC`
			)
			.bind(branch, startDate, endDate)
			.all() as Promise<{ results?: CanonicalPeriodRows['manualRows'] }>,
		rawDb
			.prepare(
				`SELECT id, archive_id, tanggal_wita, tipe, jenis, metode_bayar,
					jumlah_transaksi, total_nominal
				 FROM ringkasan_kas_arsip_harian
				 WHERE cabang_id = ?
					AND tanggal_wita >= ?
					AND tanggal_wita <= ?
				 ORDER BY tanggal_wita DESC`
			)
			.bind(branch, startDate, endDate)
			.all() as Promise<{ results?: CanonicalPeriodRows['archivedManualRows'] }>
	]);

	return {
		posDays: posResult.results || [],
		productMonths: productResult.results || [],
		manualRows: manualResult.results || [],
		archivedManualRows: archivedManualResult.results || []
	};
}

export function buildCanonicalFactsFromRows(rows: CanonicalPeriodRows): CanonicalFacts {
	const dailyMap = new Map<string, CanonicalFacts['daily'][number]>();
	const ensureDay = (tanggal: string) => {
		let day = dailyMap.get(tanggal);
		if (!day) {
			day = {
				tanggal,
				pemasukan: 0,
				pengeluaran: 0,
				transaksi: 0,
				posTunai: 0,
				posNonTunai: 0
			};
			dailyMap.set(tanggal, day);
		}
		return day;
	};

	for (const p of rows.posDays) {
		const day = ensureDay(String(p.tanggal));
		day.pemasukan += Number(p.penjualan_kotor) || 0;
		day.transaksi += Number(p.jumlah_transaksi) || 0;
		day.posTunai += Number(p.penjualan_tunai) || 0;
		day.posNonTunai += Number(p.penjualan_nontunai) || 0;
	}

	const paymentsByMonth = new Map<string, Map<string | null, number>>();
	const addManualPayment = (bulan: string, metode: string | null, nominal: number) => {
		let monthMap = paymentsByMonth.get(bulan);
		if (!monthMap) {
			monthMap = new Map<string | null, number>();
			paymentsByMonth.set(bulan, monthMap);
		}
		monthMap.set(metode, (monthMap.get(metode) ?? 0) + nominal);
	};

	for (const m of rows.manualRows) {
		const tanggal = String(m.tanggal_wita || '');
		const nominal = Number(m.nominal) || 0;
		const day = ensureDay(tanggal);
		if (m.tipe === 'in') {
			day.pemasukan += nominal;
			if (m.jenis === 'pendapatan_usaha') day.transaksi += 1;
			addManualPayment(
				tanggal.slice(0, 7),
				m.metode_bayar == null ? null : String(m.metode_bayar),
				nominal
			);
		} else if (m.tipe === 'out') {
			day.pengeluaran += nominal;
		}
	}

	for (const a of rows.archivedManualRows) {
		const tanggal = String(a.tanggal_wita || '');
		const nominal = Number(a.total_nominal) || 0;
		const day = ensureDay(tanggal);
		if (a.tipe === 'in') {
			day.pemasukan += nominal;
			if (a.jenis === 'pendapatan_usaha') day.transaksi += Number(a.jumlah_transaksi) || 0;
			addManualPayment(
				tanggal.slice(0, 7),
				a.metode_bayar == null ? null : String(a.metode_bayar),
				nominal
			);
		} else if (a.tipe === 'out') {
			day.pengeluaran += nominal;
		}
	}

	const manualPayments: CanonicalFacts['manualPayments'] = [];
	for (const [bulan, monthMap] of paymentsByMonth.entries()) {
		for (const [metode, nominal] of monthMap.entries()) {
			manualPayments.push({ bulan, metode, nominal });
		}
	}

	return {
		daily: [...dailyMap.values()].sort((a, b) => a.tanggal.localeCompare(b.tanggal)),
		manualPayments,
		products: rows.productMonths.map((r) => ({
			bulan: r.bulan,
			nama: r.nama_produk,
			totalTerjual: Number(r.totalTerjual) || 0,
			totalPendapatan: Number(r.totalPendapatan) || 0
		}))
	};
}

/**
 * Fakta rincian (harian, pembayaran, produk) dari sumber yang sama dengan
 * buildLaporanAggregate. Gagal sumber merambat sebagai error.
 */
export async function buildCanonicalFacts(
	rawDb: D1Database,
	branch: BranchId,
	startDate: string,
	endDate: string,
	preloaded?: CanonicalPeriodRows
): Promise<CanonicalFacts> {
	const rows = preloaded ?? (await loadCanonicalPeriodRows(rawDb, branch, startDate, endDate));
	return buildCanonicalFactsFromRows(rows);
}
