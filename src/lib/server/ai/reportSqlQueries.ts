/**
 * Kueri D1 terisolasi per cabang (`BranchContext`) untuk metrik pendukung
 * laporan AI: jam ramai, stok kritis, margin HPP, selera konsumen, shift, dan arsip.
 */

import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from '$lib/server/branchResolver';
import type {
	MarginProdukItem,
	SeleraKonsumenSummary,
	SesiTokoSummary,
	StokBahanSummary
} from './reportTypes';

// Ekspresi SQL untuk ekstrak tanggal dan jam WITA secara konsisten
const WITA_DATE = "date(CASE WHEN waktu LIKE '%Z' THEN datetime(waktu, '+8 hours') ELSE waktu END)";
const WITA_HOUR =
	"strftime('%H', CASE WHEN waktu LIKE '%Z' THEN datetime(waktu, '+8 hours') ELSE waktu END)";
const BK_WITA_DATE =
	"date(CASE WHEN bk.waktu LIKE '%Z' THEN datetime(bk.waktu, '+8 hours') ELSE bk.waktu END)";

interface BusyHourRow {
	jam: string;
	jumlah: number;
	nominal: number;
}

interface CriticalStockRow {
	nama: string;
	stok: number;
	ambang: number;
	satuan: string;
}

interface TotalStockRow {
	totalItem?: number;
	totalAsetStok?: number;
}

interface MarginProductRow {
	nama: string;
	omzet: number;
	hpp: number;
	labaKotor: number;
	marginPersen: number;
}

interface TasteRow {
	level: string;
	jumlah: number;
}

interface ShiftSummaryRow {
	totalSesi?: number;
	avgOmzetPerSesi?: number;
}

interface LatestShiftRow {
	id?: string;
	waktuBuka?: string;
	waktuTutup?: string | null;
	kasAwal?: number;
	isActive?: number;
}

interface ArchiveCoverageRow {
	beforeYear?: number | null;
}

/** Pola Jam Ramai (Top 3) — butuh detail transaksi aktif. */
export async function queryBusyHours(
	rawDb: D1Database,
	branchId: BranchContext,
	startYmd: string,
	endYmd: string
): Promise<string[]> {
	const res = (await rawDb
		.prepare(
			`SELECT
				${WITA_HOUR} AS jam,
				COUNT(*) AS jumlah,
				COALESCE(SUM(nominal), 0) AS nominal
			FROM buku_kas
			WHERE cabang_id = ? AND ${WITA_DATE} >= ? AND ${WITA_DATE} <= ? AND tipe = 'in' AND sumber = 'pos'
			GROUP BY ${WITA_HOUR}
			ORDER BY jumlah DESC
			LIMIT 3`
		)
		.bind(branchId, startYmd, endYmd)
		.all()) as { results?: BusyHourRow[] };
	return (res?.results || []).map((h) => `${h.jam}:00 (${h.jumlah} trx)`);
}

/** Stok bahan kritis & total aset persediaan (dilewati saat monitoring stok dijeda). */
export async function queryStockSnapshot(
	rawDb: D1Database,
	branchId: BranchContext,
	stockMonitoringPaused: boolean
): Promise<StokBahanSummary> {
	if (stockMonitoringPaused) {
		return {
			totalItem: 0,
			totalAsetStok: 0,
			bahanKritis: [],
			monitoringPaused: true
		};
	}

	const [stokKritisRes, totalBahanRes] = await Promise.all([
		rawDb
			.prepare(
				`SELECT
					nama,
					stok_saat_ini AS stok,
					ambang_stok AS ambang,
					satuan
				FROM bahan
				WHERE cabang_id = ? AND is_active = 1 AND stok_saat_ini <= ambang_stok
				ORDER BY (stok_saat_ini - ambang_stok) ASC
				LIMIT 10`
			)
			.bind(branchId)
			.all()
			.catch(() => ({ results: [] })) as Promise<{ results?: CriticalStockRow[] }>,
		rawDb
			.prepare(
				`SELECT
					COUNT(*) AS totalItem,
					COALESCE(SUM(stok_saat_ini * biaya_per_satuan), 0) AS totalAsetStok
				FROM bahan
				WHERE cabang_id = ? AND is_active = 1`
			)
			.bind(branchId)
			.first()
			.catch(() => null) as Promise<TotalStockRow | null>
	]);

	return {
		totalItem: totalBahanRes?.totalItem || 0,
		totalAsetStok: Math.round(totalBahanRes?.totalAsetStok || 0),
		bahanKritis: (stokKritisRes?.results || []).map((b) => ({
			nama: b.nama,
			stok: b.stok,
			ambang: b.ambang,
			satuan: b.satuan
		})),
		monitoringPaused: false
	};
}

/** HPP & Margin Laba Kotor per Menu (hanya saat monitoring stok aktif & snapshot lengkap). */
export async function queryProductMargins(
	rawDb: D1Database,
	branchId: BranchContext,
	startYmd: string,
	endYmd: string,
	stockMonitoringPaused: boolean
): Promise<MarginProdukItem[]> {
	if (stockMonitoringPaused) return [];

	const res = (await rawDb
		.prepare(
			`SELECT
				COALESCE(NULLIF(tk.nama_produk, ''), NULLIF(tk.nama_kustom, ''), NULLIF(p.nama, ''), 'Produk') AS nama,
				SUM(tk.nominal) AS omzet,
				SUM(COALESCE(tk.nominal_hpp, 0)) AS hpp,
				(SUM(tk.nominal) - SUM(COALESCE(tk.nominal_hpp, 0))) AS labaKotor,
				CASE
					WHEN SUM(tk.nominal) > 0 THEN
						ROUND(((SUM(tk.nominal) - SUM(COALESCE(tk.nominal_hpp, 0))) / SUM(tk.nominal)) * 100, 1)
					ELSE 0
				END AS marginPersen
			FROM transaksi_kasir tk
			JOIN buku_kas bk ON tk.buku_kas_id = bk.id AND tk.cabang_id = bk.cabang_id
			LEFT JOIN produk p ON tk.produk_id = p.id AND tk.cabang_id = p.cabang_id
			WHERE tk.cabang_id = ? AND ${BK_WITA_DATE} >= ? AND ${BK_WITA_DATE} <= ?
			GROUP BY 1
			HAVING omzet > 0
				AND COUNT(*) = COUNT(NULLIF(tk.snapshot_hpp, ''))
				AND COUNT(*) = COUNT(tk.nominal_hpp)
			ORDER BY marginPersen DESC
			LIMIT 10`
		)
		.bind(branchId, startYmd, endYmd)
		.all()
		.catch(() => ({ results: [] }))) as { results?: MarginProductRow[] };

	return (res?.results || []).map((m) => ({
		nama: m.nama,
		omzet: Math.round(m.omzet),
		hpp: Math.round(m.hpp),
		labaKotor: Math.round(m.labaKotor),
		marginPersen: m.marginPersen
	}));
}

/** Selera konsumen (tingkat gula & es) dalam periode aktif. */
export async function queryConsumerTaste(
	rawDb: D1Database,
	branchId: BranchContext,
	startYmd: string,
	endYmd: string
): Promise<SeleraKonsumenSummary> {
	const [seleraGulaRes, seleraEsRes] = await Promise.all([
		rawDb
			.prepare(
				`SELECT
					COALESCE(NULLIF(tk.gula, ''), 'Normal') AS level,
					COUNT(*) AS jumlah
				FROM transaksi_kasir tk
				JOIN buku_kas bk ON tk.buku_kas_id = bk.id AND tk.cabang_id = bk.cabang_id
				WHERE tk.cabang_id = ? AND ${BK_WITA_DATE} >= ? AND ${BK_WITA_DATE} <= ?
					AND tk.gula IS NOT NULL AND tk.gula != ''
				GROUP BY 1
				ORDER BY jumlah DESC
				LIMIT 5`
			)
			.bind(branchId, startYmd, endYmd)
			.all()
			.catch(() => ({ results: [] })) as Promise<{ results?: TasteRow[] }>,
		rawDb
			.prepare(
				`SELECT
					COALESCE(NULLIF(tk.es, ''), 'Normal') AS level,
					COUNT(*) AS jumlah
				FROM transaksi_kasir tk
				JOIN buku_kas bk ON tk.buku_kas_id = bk.id AND tk.cabang_id = bk.cabang_id
				WHERE tk.cabang_id = ? AND ${BK_WITA_DATE} >= ? AND ${BK_WITA_DATE} <= ?
					AND tk.es IS NOT NULL AND tk.es != ''
				GROUP BY 1
				ORDER BY jumlah DESC
				LIMIT 5`
			)
			.bind(branchId, startYmd, endYmd)
			.all()
			.catch(() => ({ results: [] })) as Promise<{ results?: TasteRow[] }>
	]);

	return {
		gula: (seleraGulaRes?.results || []).map((g) => ({
			level: g.level,
			jumlah: g.jumlah
		})),
		es: (seleraEsRes?.results || []).map((e) => ({
			level: e.level,
			jumlah: e.jumlah
		}))
	};
}

/** Ringkasan sesi shift toko & sesi terkini dalam periode WITA yang diminta. */
export async function queryShiftSummary(
	rawDb: D1Database,
	branchId: BranchContext,
	startYmd: string,
	endYmd: string
): Promise<SesiTokoSummary> {
	const [sesiSummaryRes, latestSesiRes] = await Promise.all([
		rawDb
			.prepare(
				`SELECT
					COUNT(*) AS totalSesi,
					COALESCE(AVG(total_omzet), 0) AS avgOmzetPerSesi
				FROM (
					SELECT
						st.id,
						COALESCE(SUM(CASE WHEN bk.tipe = 'in' AND bk.sumber = 'pos' THEN bk.nominal ELSE 0 END), 0) AS total_omzet
					FROM sesi_toko st
					LEFT JOIN buku_kas bk ON bk.id_sesi_toko = st.id AND bk.cabang_id = st.cabang_id
					WHERE st.cabang_id = ?
						AND substr(datetime(st.waktu_buka, '+8 hours'), 1, 10) >= ?
						AND substr(datetime(st.waktu_buka, '+8 hours'), 1, 10) <= ?
					GROUP BY st.id
				)`
			)
			.bind(branchId, startYmd, endYmd)
			.first()
			.catch(() => null) as Promise<ShiftSummaryRow | null>,
		// Sesi terkini DALAM periode WITA yang diminta (semantik bukaan sama dengan
		// ringkasan shift; shift lintas tengah malam ikut periode bukanya).
		rawDb
			.prepare(
				`SELECT
					id,
					datetime(waktu_buka, '+8 hours') AS waktuBuka,
					CASE WHEN waktu_tutup IS NOT NULL THEN datetime(waktu_tutup, '+8 hours') ELSE NULL END AS waktuTutup,
					kas_awal AS kasAwal,
					is_active AS isActive
				FROM sesi_toko
				WHERE cabang_id = ?
					AND substr(datetime(waktu_buka, '+8 hours'), 1, 10) >= ?
					AND substr(datetime(waktu_buka, '+8 hours'), 1, 10) <= ?
				ORDER BY waktu_buka DESC
				LIMIT 1`
			)
			.bind(branchId, startYmd, endYmd)
			.first()
			.catch(() => null) as Promise<LatestShiftRow | null>
	]);

	return {
		totalSesi: sesiSummaryRes?.totalSesi || 0,
		avgOmzetPerSesi: Math.round(sesiSummaryRes?.avgOmzetPerSesi || 0),
		sesiTerakhir: latestSesiRes?.id
			? {
					waktuBuka: latestSesiRes.waktuBuka || '',
					waktuTutup: latestSesiRes.waktuTutup || null,
					kasAwal: latestSesiRes.kasAwal || 0,
					isActive: Boolean(latestSesiRes.isActive)
				}
			: undefined
	};
}

/** Batas arsip selesai untuk anotasi cakupan rincian detail transaksi aktif. */
export async function queryArchiveCoverage(
	rawDb: D1Database,
	branchId: BranchContext,
	startYmd: string
): Promise<string | undefined> {
	const res = (await rawDb
		.prepare(
			`SELECT MAX(before_year) AS beforeYear
			 FROM archive_jobs
			 WHERE cabang_id = ? AND status = 'completed'`
		)
		.bind(branchId)
		.first()
		// Hanya anotasi cakupan, bukan angka uang: gagal baca = tanpa catatan.
		.catch(() => null)) as ArchiveCoverageRow | null;

	const beforeYear = Number(res?.beforeYear);
	return Number.isInteger(beforeYear) && startYmd < `${beforeYear}-01-01`
		? `${beforeYear}-01-01`
		: undefined;
}
