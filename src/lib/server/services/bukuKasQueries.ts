import { and, asc, desc, eq, gte, like, lt, lte, gt, or, type SQL } from 'drizzle-orm';
import { bukuKas } from '$lib/database/schema';
import type { BranchContext } from '$lib/server/branchResolver';
import { getDb } from '$lib/server/dataApiHelpers';
import { toCursorPage } from '$lib/server/dataPagination';
import { webOrderIdFromKey } from '$lib/utils/webOrderKey';
import { DomainError } from '$lib/server/domainError';
import { rentangHariWitaUtc } from '$lib/utils/dateTime';

export type Database = ReturnType<typeof getDb>;

// Kolom internal server (mutation_token, request_fingerprint) sengaja tidak diproyeksikan ke pembaca API.
const BUKU_KAS_SELECT_COLUMNS = {
	id: bukuKas.id,
	cabang_id: bukuKas.cabang_id,
	waktu: bukuKas.waktu,
	sumber: bukuKas.sumber,
	tipe: bukuKas.tipe,
	jenis: bukuKas.jenis,
	nominal: bukuKas.nominal,
	jumlah: bukuKas.jumlah,
	deskripsi: bukuKas.deskripsi,
	nama_pelanggan: bukuKas.nama_pelanggan,
	metode_bayar: bukuKas.metode_bayar,
	transaction_id: bukuKas.transaction_id,
	nomor_harian: bukuKas.nomor_harian,
	tanggal_nomor: bukuKas.tanggal_nomor,
	idempotency_key: bukuKas.idempotency_key,
	receipt_snapshot: bukuKas.receipt_snapshot,
	stock_policy_mode: bukuKas.stock_policy_mode,
	stock_policy_revision: bukuKas.stock_policy_revision,
	stock_replay_disposition: bukuKas.stock_replay_disposition,
	preparation_state: bukuKas.preparation_state,
	preparation_started_at: bukuKas.preparation_started_at,
	preparation_revision: bukuKas.preparation_revision,
	preparation_completed_at: bukuKas.preparation_completed_at,
	preparation_completed_by: bukuKas.preparation_completed_by,
	restored_from_archive: bukuKas.restored_from_archive,
	revision: bukuKas.revision,
	id_sesi_toko: bukuKas.id_sesi_toko,
	created_at: bukuKas.created_at,
	updated_at: bukuKas.updated_at
};

type BukuKasListRow = Awaited<ReturnType<typeof getBukuKasQuery>>[number];

interface BukuKasFilter {
	startTime?: string | null;
	endTime?: string | null;
	sumber?: string | null;
	tipe?: string | null;
	id?: string | null;
	transactionId?: string | null;
	idempotencyKey?: string | null;
	idSesiToko?: string | null;
	/** 'asc' default lama; 'desc' untuk riwayat terbaru dulu. */
	direction?: string | null;
	search?: string | null;
	metode?: string | null;
}

/**
 * Mengambil daftar data buku_kas dengan filter dan opsi cursor pagination.
 */
export async function getBukuKasList(
	db: Database,
	branch: string,
	filter: BukuKasFilter,
	limit: number,
	cursor: { sortValue: string; id: string } | null,
	cursorPagination: boolean
) {
	const rows = await getBukuKasQuery(db, branch, filter, limit, cursor, cursorPagination);
	if (!cursorPagination) return { rows, isPage: false as const };
	return {
		page: toCursorPage(rows, limit, (row) => ({ sortValue: row.waktu, id: String(row.id) })),
		isPage: true as const
	};
}

/**
 * Query inti buku_kas dipakai GET biasa + cursor pagination.
 * Filter search/metode/tanggal diterapkan SEBELUM limit di server.
 * direction 'desc' = terbaru dulu (waktu DESC, id DESC); default 'asc' lama.
 */
async function getBukuKasQuery(
	db: Database,
	branch: string,
	filter: BukuKasFilter,
	limit: number,
	cursor: { sortValue: string; id: string } | null,
	cursorPagination: boolean
) {
	const descDir = filter.direction === 'desc';
	const filters: SQL[] = [eq(bukuKas.cabang_id, branch)];
	if (filter.startTime) filters.push(gte(bukuKas.waktu, filter.startTime));
	if (filter.endTime) filters.push(lte(bukuKas.waktu, filter.endTime));
	if (filter.sumber) filters.push(eq(bukuKas.sumber, filter.sumber));
	if (filter.tipe) filters.push(eq(bukuKas.tipe, filter.tipe));
	if (filter.id) filters.push(eq(bukuKas.id, filter.id));
	if (filter.transactionId) filters.push(eq(bukuKas.transaction_id, filter.transactionId));
	if (filter.idempotencyKey) filters.push(eq(bukuKas.idempotency_key, filter.idempotencyKey));
	if (filter.idSesiToko) filters.push(eq(bukuKas.id_sesi_toko, filter.idSesiToko));
	if (filter.metode) {
		if (filter.metode === 'tunai') filters.push(eq(bukuKas.metode_bayar, 'tunai'));
		else if (filter.metode === 'qris' || filter.metode === 'non-tunai')
			filters.push(or(eq(bukuKas.metode_bayar, 'qris'), eq(bukuKas.metode_bayar, 'non-tunai'))!);
	}
	if (filter.search) {
		const keyword = filter.search.trim();
		const q = `%${keyword}%`;
		const clauses = [like(bukuKas.deskripsi, q), like(bukuKas.nama_pelanggan, q)];
		// Kata kunci angka murni (mis. "42") juga cocok dengan nomor antrean harian.
		if (/^\d{1,4}$/.test(keyword)) clauses.push(eq(bukuKas.nomor_harian, Number(keyword)));
		filters.push(or(...clauses)!);
	}
	if (cursor) {
		filters.push(
			descDir
				? or(
						lt(bukuKas.waktu, cursor.sortValue),
						and(eq(bukuKas.waktu, cursor.sortValue), lt(bukuKas.id, cursor.id))
					)!
				: or(
						gt(bukuKas.waktu, cursor.sortValue),
						and(eq(bukuKas.waktu, cursor.sortValue), gt(bukuKas.id, cursor.id))
					)!
		);
	}

	return db
		.select(BUKU_KAS_SELECT_COLUMNS)
		.from(bukuKas)
		.where(and(...filters))
		.orderBy(
			...(descDir ? [desc(bukuKas.waktu), desc(bukuKas.id)] : [asc(bukuKas.waktu), asc(bukuKas.id)])
		)
		.limit(cursorPagination ? limit + 1 : limit);
}

// KENAPA: route HTTP hanya boleh auth + parse + respons; resolusi DB milik
// boundary server agar route tidak masuk allowlist import DB langsung.
/** Operational history is limited to recent POS orders, never the owner's complete ledger. */
export async function getOrderHistoryForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	filter: {
		rentang?: string | null;
		search?: string | null;
		metode?: string | null;
		idempotencyKey?: string | null;
	},
	limit: number,
	cursor: { sortValue: string; id: string } | null,
	cursorPagination: boolean
) {
	const rentang = filter.rentang ?? 'hari-ini';
	if (rentang !== 'hari-ini' && rentang !== '7-hari')
		throw new DomainError(400, 'Rentang riwayat pesanan tidak valid');
	const metode = filter.metode || null;
	if (metode && !['tunai', 'qris', 'non-tunai'].includes(metode))
		throw new DomainError(400, 'Metode pembayaran tidak valid');
	const search = filter.search?.trim() || null;
	if (search && search.length > 200) throw new DomainError(400, 'Pencarian maksimal 200 karakter');
	const key = filter.idempotencyKey;
	if (key != null && !webOrderIdFromKey(key))
		throw new DomainError(400, 'Kode transaksi web tidak valid');
	const { startUtc, endUtc } = rentangHariWitaUtc(rentang === '7-hari' ? 7 : 1);
	const result = await getBukuKasListForBranch(
		platform,
		branch,
		{
			startTime: startUtc,
			endTime: endUtc,
			sumber: 'pos',
			tipe: 'in',
			direction: 'desc',
			search,
			idempotencyKey: key,
			metode
		},
		limit,
		cursor,
		cursorPagination
	);
	const order = (row: BukuKasListRow) => ({
		id: row.id,
		transaction_id: row.transaction_id,
		nomor_harian: row.nomor_harian,
		tanggal_nomor: row.tanggal_nomor,
		idempotency_key: row.idempotency_key,
		receipt_snapshot: row.receipt_snapshot,
		waktu: row.waktu,
		deskripsi: row.deskripsi,
		nama_pelanggan: row.nama_pelanggan,
		nominal: row.nominal,
		tipe: row.tipe,
		sumber: row.sumber,
		metode_bayar: row.metode_bayar
	});
	return result.isPage
		? { isPage: true as const, page: { ...result.page, data: result.page.data.map(order) } }
		: { isPage: false as const, rows: result.rows.map(order) };
}

export function getBukuKasListForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	filter: BukuKasFilter,
	limit: number,
	cursor: { sortValue: string; id: string } | null,
	cursorPagination: boolean
) {
	return getBukuKasList(getDb(platform, branch), branch, filter, limit, cursor, cursorPagination);
}
