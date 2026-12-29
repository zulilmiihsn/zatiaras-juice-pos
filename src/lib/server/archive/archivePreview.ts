import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from '../branchResolver';
import { cutoffForYear } from './archiveService';
import { ArchiveUseCaseError } from './archiveSnapshot';

interface ArchivePreview {
	branch: string;
	before_year: number;
	cutoff_wita: string;
	counts: { buku_kas: number; pos: number; manual: number; transaksi_kasir: number };
	financials: { total_in: number; total_out: number };
	pending_orders: number;
}

export function validateArchiveYear(year: number): void {
	if (!Number.isInteger(year) || year < 2020 || year > 2100) {
		throw new ArchiveUseCaseError(400, 'Tahun tidak valid');
	}
}

async function previewArchiveCounts(
	rawDb: D1Database,
	branch: BranchContext,
	cutoff: string,
	start?: string
) {
	const timeBound = start
		? 'julianday(waktu) < julianday(?) AND julianday(waktu) >= julianday(?)'
		: 'waktu < ?';
	const joinedTimeBound = start
		? 'julianday(bk.waktu) < julianday(?) AND julianday(bk.waktu) >= julianday(?)'
		: 'bk.waktu < ?';
	const bounds = start ? [branch, cutoff, start] : [branch, cutoff];
	const [bukuKasStats, transaksiCount, pendingOrders] = await Promise.all([
		rawDb
			.prepare(
				`SELECT
					COUNT(*) as total_rows,
					SUM(CASE WHEN sumber = 'pos' THEN 1 ELSE 0 END) as pos_count,
					SUM(CASE WHEN sumber != 'pos' THEN 1 ELSE 0 END) as manual_count,
					SUM(CASE WHEN tipe = 'in' THEN nominal ELSE 0 END) as total_in,
					SUM(CASE WHEN tipe = 'out' THEN nominal ELSE 0 END) as total_out
				 FROM buku_kas
				 WHERE cabang_id = ? AND ${timeBound}`
			)
			.bind(...bounds)
			.first() as Promise<{
			total_rows?: number;
			pos_count?: number;
			manual_count?: number;
			total_in?: number;
			total_out?: number;
		} | null>,
		rawDb
			.prepare(
				`SELECT COUNT(*) as count
				 FROM transaksi_kasir tk
				 INNER JOIN buku_kas bk ON bk.cabang_id = tk.cabang_id AND bk.id = tk.buku_kas_id
				 WHERE tk.cabang_id = ? AND ${joinedTimeBound}`
			)
			.bind(...bounds)
			.first() as Promise<{ count?: number } | null>,
		rawDb
			.prepare(
				`SELECT COUNT(*) as count FROM buku_kas
				 WHERE cabang_id = ? AND sumber = 'pos' AND preparation_state = 'pending' AND ${timeBound}`
			)
			.bind(...bounds)
			.first<{ count: number }>()
			.catch(() => {
				throw new ArchiveUseCaseError(503, 'Status Antrean belum dapat diperiksa.');
			})
	]);

	if (!pendingOrders || !Number.isSafeInteger(pendingOrders.count))
		throw new ArchiveUseCaseError(503, 'Status Antrean belum dapat diperiksa.');
	return {
		counts: {
			buku_kas: bukuKasStats?.total_rows || 0,
			pos: bukuKasStats?.pos_count || 0,
			manual: bukuKasStats?.manual_count || 0,
			transaksi_kasir: transaksiCount?.count || 0
		},
		financials: {
			total_in: bukuKasStats?.total_in || 0,
			total_out: bukuKasStats?.total_out || 0
		},
		pending_orders: pendingOrders.count
	};
}

/** Preview arsip tanpa mutasi. */
export async function previewArchive(
	rawDb: D1Database,
	branch: BranchContext,
	year: number
): Promise<ArchivePreview> {
	validateArchiveYear(year);
	const { cutoff } = cutoffForYear(year);
	return {
		branch,
		before_year: year,
		cutoff_wita: cutoff,
		...(await previewArchiveCounts(rawDb, branch, cutoff))
	};
}

function archiveDate(value: string): Date {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value))
		throw new ArchiveUseCaseError(400, 'Tanggal arsip tidak valid');
	const [year, month, day] = value.split('-').map(Number);
	if (year < 2020 || year > 2100) throw new ArchiveUseCaseError(400, 'Tanggal arsip tidak valid');
	const utc = new Date(Date.UTC(year, month - 1, day));
	if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day)
		throw new ArchiveUseCaseError(400, 'Tanggal arsip tidak valid');
	return utc;
}

export interface ArchiveDateRange {
	from: string;
	through: string;
}

export function rangeBounds(range: ArchiveDateRange) {
	const first = archiveDate(range.from),
		last = archiveDate(range.through);
	if (first > last)
		throw new ArchiveUseCaseError(400, 'Tanggal awal harus sebelum atau sama dengan tanggal akhir');
	return {
		start: new Date(first.getTime() - 8 * 60 * 60 * 1000).toISOString(),
		cutoff: new Date(last.getTime() + 16 * 60 * 60 * 1000).toISOString()
	};
}

/** Inclusive WITA dates represented by a half-open UTC interval. */
export async function previewArchiveRange(
	rawDb: D1Database,
	branch: BranchContext,
	from: string,
	through: string
) {
	const { start, cutoff } = rangeBounds({ from, through });
	return { branch, from, through, ...(await previewArchiveCounts(rawDb, branch, cutoff, start)) };
}
