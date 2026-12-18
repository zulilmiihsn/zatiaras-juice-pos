import type { BranchId, BranchContext } from '$lib/server/branchResolver';
import type { D1Database } from '@cloudflare/workers-types';
import { getRawDb } from '$lib/server/dataApiHelpers';
import {
	TAX_CONTRACT_VERSION,
	calculateEngineTax,
	legacyToSettings,
	validateTaxSettings
} from '$lib/tax/engine';
import type { TaxSettings } from '$lib/types/pajak';

function taxLabelFor(settings: TaxSettings): string {
	if (!settings.isTaxEnabled) return 'Pajak Dinonaktifkan (0%)';
	const active = settings.taxes.filter((t) => t.isEnabled && t.persentase > 0);
	if (active.length === 0) return 'Tidak Ada Pajak Aktif (0%)';
	if (active.length === 1) return `${active[0].nama} (${active[0].persentase}%)`;
	const sum = active.reduce((s, t) => s + t.persentase, 0);
	return `Total Pajak ${sum}% (${active.map((t) => `${t.nama.split('(')[0].trim()} ${t.persentase}%`).join(', ')})`;
}

export type LaporanAggregate = {
	summary: {
		pendapatan: number;
		pengeluaran: number;
		saldo: number;
		labaKotor: number;
		pajak: number;
		labaBersih: number;
	};
	pemasukanUsaha: Array<Record<string, unknown>>;
	pemasukanLain: Array<Record<string, unknown>>;
	bebanUsaha: Array<Record<string, unknown>>;
	bebanLain: Array<Record<string, unknown>>;
	transactions: Array<Record<string, unknown>>;
	taxContext?: {
		contract: number;
		revision: number;
		omzetUsaha: number;
		ytdBefore: number;
		ytdEnd: number;
		perTahun: Array<{ tahun: string; omzet: number; pajak: number }>;
		breakdowns: Array<{ nama: string; persentase: number; nominal: number }>;
		label: string;
	};
};

/** Nama produk laporan: varian ukuran digabung (laporan, dashboard, konteks AI). */
export function canonicalProductName(name: unknown, fallback = 'Item'): string {
	return String(name || fallback)
		.replace(/\s*\((?:Jumbo|Reguler)\)/gi, '')
		.trim();
}

// Aturan kanonik tunggal: baris buku_kas manual (bukan POS) dan tanggal WITA-nya.
// POS dibaca dari ringkasan harian, yang bertahan setelah transaksi diarsipkan.
// Samakan predikat dan ekspresi tanggal dengan indeks parsial idx_buku_kas_manual_wita (0059).
const MANUAL_ROW = "coalesce(sumber, '') <> 'pos'";
const MANUAL_WITA_DATE = "date(datetime(waktu, '+8 hours'))";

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

/**
 * Menyusun laporan ter-agregasi untuk rentang tanggal WITA dari tabel harian
 * (daily_sales_summary + daily_product_sales) + entri manual buku_kas.
 *
 * Tidak men-scan transaksi_kasir atau seluruh buku_kas: baca dibatasi oleh
 * (hari x produk), bukan volume transaksi. POS direpresentasikan sebagai baris
 * ringkas per (produk x metode); entri manual diteruskan apa adanya. Bentuk
 * keluaran identik dengan getReportData lama agar UI tidak perlu berubah.
 *
 * `startDate`/`endDate` adalah tanggal WITA 'YYYY-MM-DD'.
 */
export async function buildLaporanAggregate(
	rawDb: D1Database,
	branch: BranchId,
	startDate: string,
	endDate: string,
	preloaded?: CanonicalPeriodRows
): Promise<LaporanAggregate> {
	let posGrossValue: number;
	let productRows: Array<{ nama_produk?: string; cash?: number; non_cash?: number }>;
	let manualRows: Array<Record<string, unknown>>;
	let archivedManualRows: Array<Record<string, unknown>>;

	if (preloaded) {
		posGrossValue = preloaded.posDays.reduce((sum, r) => sum + (Number(r.penjualan_kotor) || 0), 0);
		productRows = preloaded.productMonths;
		manualRows = preloaded.manualRows;
		archivedManualRows = preloaded.archivedManualRows;
	} else {
		const [summaryRow, productResult, manualResult, archivedManualResult] = await Promise.all([
			rawDb
				.prepare(
					`SELECT COALESCE(SUM(penjualan_kotor),0) AS gross
				 FROM ringkasan_penjualan_harian
				 WHERE cabang_id = ? AND tanggal_penjualan >= ? AND tanggal_penjualan <= ?`
				)
				.bind(branch, startDate, endDate)
				.first() as Promise<{ gross?: number } | null>,
			rawDb
				.prepare(
					`SELECT nama_produk,
						COALESCE(SUM(penjualan_tunai),0) AS cash,
						COALESCE(SUM(penjualan_nontunai),0) AS non_cash
					 FROM penjualan_produk_harian
					 WHERE cabang_id = ? AND tanggal_penjualan >= ? AND tanggal_penjualan <= ?
					 GROUP BY nama_produk`
				)
				.bind(branch, startDate, endDate)
				.all() as Promise<{
				results?: Array<{ nama_produk?: string; cash?: number; non_cash?: number }>;
			}>,
			rawDb
				.prepare(
					`SELECT id, transaction_id, waktu, sumber, tipe, jenis, nominal,
						deskripsi, metode_bayar, nama_pelanggan
					 FROM buku_kas
					 WHERE cabang_id = ?
						AND ${MANUAL_ROW}
						AND ${MANUAL_WITA_DATE} >= ?
						AND ${MANUAL_WITA_DATE} <= ?
					 ORDER BY waktu DESC`
				)
				.bind(branch, startDate, endDate)
				.all() as Promise<{ results?: Array<Record<string, unknown>> }>,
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
				.all() as Promise<{ results?: Array<Record<string, unknown>> }>
		]);
		posGrossValue = Number(summaryRow?.gross || 0);
		productRows = productResult.results || [];
		manualRows = manualResult.results || [];
		archivedManualRows = archivedManualResult.results || [];
	}

	const transactions: Array<Record<string, unknown>> = [];
	const groupedProducts = new Map<string, { cash: number; nonCash: number }>();
	for (const p of productRows) {
		const name = canonicalProductName(p.nama_produk);
		const current = groupedProducts.get(name) || { cash: 0, nonCash: 0 };
		current.cash += Number(p.cash || 0);
		current.nonCash += Number(p.non_cash || 0);
		groupedProducts.set(name, current);
	}
	for (const [name, p] of groupedProducts.entries()) {
		if (p.cash > 0) {
			transactions.push({
				id: `pos:${name}:tunai`,
				transaction_id: null,
				waktu: endDate,
				sumber: 'pos',
				tipe: 'in',
				jenis: 'pendapatan_usaha',
				nominal: p.cash,
				deskripsi: name,
				metode_bayar: 'tunai'
			});
		}
		if (p.nonCash > 0) {
			transactions.push({
				id: `pos:${name}:non-tunai`,
				transaction_id: null,
				waktu: endDate,
				sumber: 'pos',
				tipe: 'in',
				jenis: 'pendapatan_usaha',
				nominal: p.nonCash,
				deskripsi: name,
				metode_bayar: 'non-tunai'
			});
		}
	}

	let manualIncome = 0;
	let manualExpense = 0;
	for (const m of manualRows) {
		const value = Number(m.nominal) || 0;
		const entry: Record<string, unknown> = {
			...m,
			sumber: m.sumber || 'catat',
			nominal: value,
			deskripsi: m.deskripsi || 'Transaksi Lainnya'
		};
		delete entry.tanggal_wita;
		transactions.push(entry);
		if (m.tipe === 'in') manualIncome += value;
		else if (m.tipe === 'out') manualExpense += value;
	}

	for (const a of archivedManualRows) {
		const value = Number(a.total_nominal) || 0;
		transactions.push({
			id: `arsip:${a.id}`,
			transaction_id: a.archive_id,
			waktu: `${a.tanggal_wita}T00:00:00.000Z`,
			sumber: 'arsip',
			tipe: a.tipe,
			jenis: a.jenis,
			nominal: value,
			deskripsi: `Arsip Kas (${a.jumlah_transaksi} transaksi)`,
			metode_bayar: a.metode_bayar || 'lainnya'
		});
		if (a.tipe === 'in') manualIncome += value;
		else if (a.tipe === 'out') manualExpense += value;
	}

	const posGross = posGrossValue;
	const pemasukan = transactions.filter((t) => t.tipe === 'in');
	const pengeluaran = transactions.filter((t) => t.tipe === 'out');
	// pemasukanUsaha sudah mencakup baris POS (sumber pos dari agregat
	// produk). Jangan tambah posGross ke seluruhnya tanpa kecuali POS.
	const manualUsaha = pemasukan.filter((t) => t.jenis === 'pendapatan_usaha' && t.sumber !== 'pos');
	const pemasukanUsaha = pemasukan.filter((t) => t.jenis === 'pendapatan_usaha');
	const pemasukanLain = pemasukan.filter((t) => t.jenis === 'lainnya');
	const bebanUsaha = pengeluaran.filter((t) => t.jenis === 'beban_usaha');
	const bebanLain = pengeluaran.filter((t) => t.jenis === 'lainnya');

	const omzetUsaha = posGross + manualUsaha.reduce((sum, t) => sum + (Number(t.nominal) || 0), 0);
	const totalPemasukan = posGross + manualIncome;
	const totalPengeluaran = manualExpense;
	const labaKotor = totalPemasukan - totalPengeluaran;

	// Pajak via mesin kanonik + config persisted (v2 atau legacy).
	// Omzet usaha = POS + manual usaha aktif + arsip manual, tanpa ganda.
	// Rentang lintas tahun dipecah per tahun pajak; threshold reset tiap Januari.
	async function turnoverBetween(from: string, to: string): Promise<number> {
		if (from > to) return 0;
		// Query WAJIB: gagal dibaca -> propagasikan error, jangan tampilkan 0 palsu.
		const [p, m, a] = await Promise.all([
			rawDb
				.prepare(
					`SELECT COALESCE(SUM(penjualan_kotor),0) AS gross
					 FROM ringkasan_penjualan_harian
					 WHERE cabang_id = ? AND tanggal_penjualan >= ? AND tanggal_penjualan <= ?`
				)
				.bind(branch, from, to)
				.first() as Promise<{ gross?: number }>,
			rawDb
				.prepare(
					`SELECT COALESCE(SUM(nominal),0) AS total
					 FROM buku_kas
					 WHERE cabang_id = ? AND tipe = 'in' AND jenis = 'pendapatan_usaha'
						AND ${MANUAL_ROW}
						AND ${MANUAL_WITA_DATE} >= ? AND ${MANUAL_WITA_DATE} <= ?`
				)
				.bind(branch, from, to)
				.first() as Promise<{ total?: number }>,
			rawDb
				.prepare(
					`SELECT COALESCE(SUM(total_nominal),0) AS total
					 FROM ringkasan_kas_arsip_harian
					 WHERE cabang_id = ? AND tipe = 'in' AND jenis = 'pendapatan_usaha'
						AND tanggal_wita >= ? AND tanggal_wita <= ?`
				)
				.bind(branch, from, to)
				.first() as Promise<{ total?: number }>
		]);
		return Number(p?.gross || 0) + Number(m?.total || 0) + Number(a?.total || 0);
	}

	let persistedSettings = legacyToSettings(null);
	let taxRevision = 0;
	try {
		const taxConfigRow = (await rawDb
			.prepare(
				`SELECT nilai FROM pengaturan WHERE cabang_id = ? AND kunci = 'pajak_config' LIMIT 1`
			)
			.bind(branch)
			.first()) as { nilai?: string } | null;
		if (taxConfigRow?.nilai) {
			const parsed = JSON.parse(taxConfigRow.nilai) as {
				schema_version?: number;
				revision?: number;
				settings?: unknown;
				enabled?: boolean;
				rate?: number;
			};
			if (!parsed || typeof parsed !== 'object') {
				throw new Error('konfigurasi pajak bukan object');
			}
			if (parsed.schema_version === 2) {
				const v = validateTaxSettings(parsed.settings);
				if (!v.ok) {
					throw new Error('konfigurasi pajak v2 tidak valid');
				}
				persistedSettings = parsed.settings as typeof persistedSettings;
				taxRevision = Number(parsed.revision || 0);
			} else {
				persistedSettings = legacyToSettings(parsed);
			}
		}
	} catch (cause) {
		throw new Error(
			'Konfigurasi pajak tersimpan tidak valid. Laporan pajak ditahan agar tarif tidak keliru.',
			{ cause }
		);
	}

	const startYear = Number(startDate.slice(0, 4));
	const endYear = Number(endDate.slice(0, 4));
	const perTahun: Array<{ tahun: string; omzet: number; pajak: number }> = [];
	const breakdownTotal = new Map<string, { nama: string; persentase: number; nominal: number }>();
	let pajak = 0;
	let ytdBeforeFirst = 0;
	let ytdEndLast = 0;
	for (let y = startYear; y <= endYear; y++) {
		const segStart = y === startYear ? startDate : `${y}-01-01`;
		const segEnd = y === endYear ? endDate : `${y}-12-31`;
		const segTurnover =
			startYear === endYear && segStart === startDate && segEnd === endDate
				? omzetUsaha
				: await turnoverBetween(segStart, segEnd);
		// YTD sebelum segmen = omzet 1 Jan s/d sehari sebelum segmen (reset tiap Januari).
		const ytdBefore =
			segStart <= `${y}-01-01` ? 0 : await turnoverBetween(`${y}-01-01`, prevDay(segStart));
		const res = calculateEngineTax({
			settings: persistedSettings,
			periodTurnover: segTurnover,
			periodGrossProfit: 0,
			ytdTurnoverBefore: ytdBefore
		});
		pajak += res.totalPajak;
		for (const b of res.breakdowns) {
			const cur = breakdownTotal.get(b.id) ?? {
				nama: b.nama,
				persentase: b.persentase,
				nominal: 0
			};
			cur.nominal += b.nominalPajak;
			breakdownTotal.set(b.id, cur);
		}
		perTahun.push({ tahun: String(y), omzet: segTurnover, pajak: res.totalPajak });
		if (y === startYear) ytdBeforeFirst = ytdBefore;
		ytdEndLast = Math.max(segTurnover, ytdBefore + segTurnover);
	}

	function prevDay(ymd: string): string {
		const d = new Date(`${ymd}T00:00:00Z`);
		d.setUTCDate(d.getUTCDate() - 1);
		return d.toISOString().slice(0, 10);
	}

	return {
		summary: {
			pendapatan: totalPemasukan,
			pengeluaran: totalPengeluaran,
			saldo: labaKotor,
			labaKotor,
			pajak,
			labaBersih: labaKotor - pajak
		},
		pemasukanUsaha,
		pemasukanLain,
		bebanUsaha,
		bebanLain,
		transactions,
		taxContext: {
			contract: TAX_CONTRACT_VERSION,
			revision: taxRevision,
			omzetUsaha,
			ytdBefore: ytdBeforeFirst,
			ytdEnd: ytdEndLast,
			perTahun,
			breakdowns: [...breakdownTotal.values()],
			label: taxLabelFor(persistedSettings)
		}
	};
}

// KENAPA: route HTTP hanya boleh auth + parse + respons; resolusi DB milik
// boundary server agar route tidak masuk allowlist import DB langsung.
export function buildLaporanAggregateForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	startDate: string,
	endDate: string
): Promise<LaporanAggregate> {
	return buildLaporanAggregate(getRawDb(platform, branch), branch, startDate, endDate);
}
