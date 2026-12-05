import { and, eq, gte, lte, asc } from 'drizzle-orm';
import { formatDateYmdWita } from '$lib/utils/dateTime';
import { dailySalesSummary, bukuKas } from '$lib/database/schema';
import type { BranchContext, BranchId, DrizzleDb } from '$lib/server/branchResolver';
import type { D1Database } from '@cloudflare/workers-types';
import { getDb, getRawDb } from '$lib/server/dataApiHelpers';
import { canonicalProductName } from '$lib/server/reportQueries';

const DAILY_SALES_SUMMARY_SELECT_COLUMNS = {
	id: dailySalesSummary.id,
	cabang_id: dailySalesSummary.cabang_id,
	tanggal_penjualan: dailySalesSummary.tanggal_penjualan,
	jumlah_transaksi: dailySalesSummary.jumlah_transaksi,
	jumlah_item: dailySalesSummary.jumlah_item,
	penjualan_kotor: dailySalesSummary.penjualan_kotor,
	penjualan_tunai: dailySalesSummary.penjualan_tunai,
	penjualan_nontunai: dailySalesSummary.penjualan_nontunai,
	total_hpp: dailySalesSummary.total_hpp,
	created_at: dailySalesSummary.created_at,
	updated_at: dailySalesSummary.updated_at
};

/**
 * Statistik dashboard untuk rentang, dari ringkasan harian
 * (daily_sales_summary, sudah memuat total_hpp). Satu metode — tabel ringkasan
 * dijamin ada (migrasi 0004/0007) dan dijaga konsisten oleh checkout/void.
 * Periode tanpa penjualan → summary kosong (konsumen menghitungnya nol).
 */
export async function getDashboardStats(
	db: DrizzleDb,
	branch: BranchId,
	startTime: string,
	endTime: string
): Promise<Record<string, unknown>> {
	const startDate = formatDateYmdWita(startTime);
	const endDate = formatDateYmdWita(endTime);
	const summary = await db
		.select(DAILY_SALES_SUMMARY_SELECT_COLUMNS)
		.from(dailySalesSummary)
		.where(
			and(
				eq(dailySalesSummary.cabang_id, branch),
				gte(dailySalesSummary.tanggal_penjualan, startDate),
				lte(dailySalesSummary.tanggal_penjualan, endDate)
			)
		)
		.orderBy(asc(dailySalesSummary.tanggal_penjualan));
	return { summary };
}

/** Ringkasan pemasukan harian untuk grafik mingguan, dari daily_sales_summary. */
export async function getWeeklyIncomeSummary(
	db: DrizzleDb,
	branch: BranchId,
	startTime: string,
	endTime: string
): Promise<unknown[]> {
	const startDate = formatDateYmdWita(startTime);
	const endDate = formatDateYmdWita(endTime);
	return db
		.select(DAILY_SALES_SUMMARY_SELECT_COLUMNS)
		.from(dailySalesSummary)
		.where(
			and(
				eq(dailySalesSummary.cabang_id, branch),
				gte(dailySalesSummary.tanggal_penjualan, startDate),
				lte(dailySalesSummary.tanggal_penjualan, endDate)
			)
		)
		.orderBy(asc(dailySalesSummary.tanggal_penjualan));
}

/** Top 3 produk terlaris untuk rentang, dari daily_product_sales. */
export async function getBestSellersSummary(
	rawDb: D1Database,
	branch: BranchId,
	startTime: string,
	endTime: string
): Promise<unknown[]> {
	const startDate = formatDateYmdWita(startTime);
	const endDate = formatDateYmdWita(endTime);
	const rows = await rawDb
		.prepare(
			`SELECT produk_id,
			        MIN(nama_produk) AS nama_produk,
			        SUM(jumlah) AS total_qty,
			        SUM(penjualan_kotor) AS penjualan_kotor
				 FROM penjualan_produk_harian
				 WHERE cabang_id = ? AND tanggal_penjualan >= ? AND tanggal_penjualan <= ?
					AND (produk_id NOT LIKE 'custom:%' AND produk_id != '__custom__')
				 GROUP BY produk_id
				 ORDER BY total_qty DESC
				 LIMIT 3`
		)
		.bind(branch, startDate, endDate)
		.all();

	return ((rows.results || []) as Array<Record<string, unknown>>).map((row) => ({
		...row,
		nama_produk: canonicalProductName(row.nama_produk, '')
	}));
}

/** Header transaksi POS dalam rentang (untuk agregasi kas 7 hari di klien). */
export async function getPosKas7Hari(
	db: DrizzleDb,
	branch: BranchId,
	startTime: string,
	endTime: string
): Promise<unknown[]> {
	return db
		.select({ transaction_id: bukuKas.transaction_id, waktu: bukuKas.waktu })
		.from(bukuKas)
		.where(
			and(
				eq(bukuKas.cabang_id, branch),
				eq(bukuKas.sumber, 'pos'),
				gte(bukuKas.waktu, startTime),
				lte(bukuKas.waktu, endTime)
			)
		);
}

// KENAPA: route HTTP hanya boleh auth + parse + respons; resolusi DB milik
// boundary server agar route tidak masuk allowlist import DB langsung.
export function getDashboardStatsForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	startTime: string,
	endTime: string
) {
	return getDashboardStats(getDb(platform, branch), branch, startTime, endTime);
}

export function getWeeklyIncomeSummaryForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	startTime: string,
	endTime: string
) {
	return getWeeklyIncomeSummary(getDb(platform, branch), branch, startTime, endTime);
}

export function getBestSellersSummaryForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	startTime: string,
	endTime: string
) {
	return getBestSellersSummary(getRawDb(platform, branch), branch, startTime, endTime);
}

export function getPosKas7HariForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	startTime: string,
	endTime: string
) {
	return getPosKas7Hari(getDb(platform, branch), branch, startTime, endTime);
}
