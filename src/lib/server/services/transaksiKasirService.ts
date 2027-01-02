import type { D1Database } from '@cloudflare/workers-types';
import { buildDailySummaryReversalStatements } from '$lib/server/dailySummary';
import { normalizeBranch, requireBranch, type BranchContext } from '$lib/server/branchResolver';
import { notifyMenuChanged } from '$lib/server/webOrders/client';
import { toCursorPage } from '$lib/server/dataPagination';
import { getRawDb, publish, auditDataChange } from '$lib/server/dataApiHelpers';
import { newMutationToken, claimLedgerStatement, batchClaimChanges } from '$lib/server/ledgerCas';
import { DomainError } from '$lib/server/domainError';

export type SessionUser = App.Locals['authSession'];

interface TransaksiKasirFilter {
	startTime?: string | null;
	endTime?: string | null;
	id?: string | null;
	transactionId?: string | null;
	bukuKasIds?: string[] | null;
}

/**
 * Mengambil daftar baris transaksi_kasir (item POS).
 */
async function getTransaksiKasirList(
	rawDb: D1Database,
	branch: string,
	filter: TransaksiKasirFilter,
	limit: number,
	cursor: { sortValue: string; id: string } | null,
	cursorPagination: boolean
) {
	const filters = ['cabang_id = ?'];
	const values: unknown[] = [branch];
	if (filter.startTime) {
		filters.push('created_at >= ?');
		values.push(filter.startTime);
	}
	if (filter.endTime) {
		filters.push('created_at <= ?');
		values.push(filter.endTime);
	}
	if (filter.id) {
		filters.push('id = ?');
		values.push(filter.id);
	}
	if (filter.transactionId) {
		filters.push('transaction_id = ?');
		values.push(filter.transactionId);
	}
	if (cursor) {
		filters.push('(created_at > ? OR (created_at = ? AND id > ?))');
		values.push(cursor.sortValue, cursor.sortValue, cursor.id);
	}
	if (filter.bukuKasIds && filter.bukuKasIds.length) {
		filters.push(`buku_kas_id IN (${filter.bukuKasIds.map(() => '?').join(',')})`);
		values.push(...filter.bukuKasIds);
	}

	const snapshotSelect = `nama_produk, harga_dasar, total_tambahan, snapshot_tambahan, gula, es, catatan, snapshot_hpp, nominal_hpp`;
	const rows = await rawDb
		.prepare(
			`SELECT
				id, cabang_id, buku_kas_id, produk_id, nama_kustom, jumlah, nominal, harga,
				${snapshotSelect},
				transaction_id, created_at, updated_at
			 FROM transaksi_kasir
			 WHERE ${filters.join(' AND ')}
				 ORDER BY created_at ASC, id ASC
				 LIMIT ?`
		)
		.bind(...values, cursorPagination ? limit + 1 : limit)
		.all();
	const data = (rows.results || []) as Array<{ id: string; created_at: string }>;

	if (!cursorPagination) return { rows: data, isPage: false as const };
	return {
		page: toCursorPage(data, limit, (row) => ({ sortValue: row.created_at, id: String(row.id) })),
		isPage: true as const
	};
}

/**
 * Membatalkan/void transaksi POS dengan CAS:
 * 1. Baca header + revision dulu, lalu snapshot item/mutasi/agregat
 * 2. Klaim header dalam satu batch; semua efek diguard token klaim
 * 3. Penanda void permanen ditulis dengan guard sebelum header dihapus terakhir
 */
export async function voidTransaksiKasir(
	rawDb: D1Database,
	branch: string,
	session: SessionUser,
	platform: App.Platform | undefined,
	transactionId: string
) {
	const headers = ((
		await rawDb
			.prepare(
				`SELECT id, transaction_id, idempotency_key, request_fingerprint, revision,
					stock_policy_mode, restored_from_archive,
					EXISTS (SELECT 1 FROM sesi_toko s JOIN kiosk_shift_cutover k ON k.cabang_id=s.cabang_id
							WHERE s.cabang_id=b.cabang_id AND s.id=b.id_sesi_toko AND s.is_active=1 AND s.kiosk_managed=1) AS active_kiosk_shift,
						EXISTS (SELECT 1 FROM pos_impor_supabase i WHERE i.cabang_id=b.cabang_id AND i.buku_kas_id=b.id) AS imported
				 FROM buku_kas b WHERE cabang_id = ? AND transaction_id = ? AND sumber = 'pos'`
			)
			.bind(branch, transactionId)
			.all()
	).results || []) as Array<{
		id: string;
		transaction_id: string;
		idempotency_key?: string | null;
		request_fingerprint?: string | null;
		revision?: number | null;
		imported: number;
		active_kiosk_shift: number;
		stock_policy_mode?: 'tracked' | 'ignored' | null;
		restored_from_archive?: number | boolean | null;
	}>;
	if (headers.length === 0) {
		const marker = (await rawDb
			.prepare(
				`SELECT transaction_id FROM pos_void_markers WHERE cabang_id = ? AND transaction_id = ? LIMIT 1`
			)
			.bind(branch, transactionId)
			.first()) as { transaction_id?: string } | null;
		if (marker) return { ok: true, duplicate: true };
		throw new DomainError(404, 'Transaksi POS tidak ditemukan');
	}
	if (headers.length > 1) throw new DomainError(409, 'Data transaksi tidak konsisten');
	const header = headers[0];
	if (header.imported)
		throw new DomainError(409, 'Transaksi impor POS lama tidak dapat dibatalkan.');
	if (header.active_kiosk_shift)
		throw new DomainError(
			409,
			'Tutup shift kios dan tunggu sinkronisasi sebelum membatalkan transaksi ini.'
		);
	const expectedRevision = Number(header.revision ?? 0);
	const restoredFromArchive =
		header.restored_from_archive === 1 || header.restored_from_archive === true;
	const usesLegacyProductFallback = header.stock_policy_mode == null && !restoredFromArchive;

	const itemRows = ((
		await rawDb
			.prepare(
				`SELECT produk_id, jumlah FROM transaksi_kasir WHERE cabang_id = ? AND transaction_id = ?`
			)
			.bind(branch, transactionId)
			.all()
	).results || []) as Array<{ produk_id: string | null; jumlah: number }>;
	if (itemRows.length === 0) throw new DomainError(404, 'Transaksi POS tidak ditemukan');

	const branchId = requireBranch(branch);
	const mutationToken = newMutationToken();
	const summaryReversal = await buildDailySummaryReversalStatements(
		rawDb,
		branchId,
		transactionId,
		{ headerId: header.id, mutationToken }
	);
	if (!summaryReversal.found) {
		throw new DomainError(409, 'Transaksi POS tidak konsisten dengan buku kas');
	}

	const productMutationRows = restoredFromArchive
		? []
		: (((
				await rawDb
					.prepare(
						`SELECT produk_id, delta_jumlah FROM produk_mutasi
						 WHERE cabang_id = ? AND referensi_id = ? AND sumber = 'pos'`
					)
					.bind(branch, transactionId)
					.all()
			).results || []) as Array<{ produk_id: string; delta_jumlah: number }>);
	const mutasiRows = restoredFromArchive
		? []
		: (((
				await rawDb
					.prepare(
						`SELECT bahan_id, delta_jumlah FROM bahan_mutasi
						 WHERE cabang_id = ? AND referensi_id = ? AND sumber IN ('pos', 'pos_transaction')`
					)
					.bind(branch, transactionId)
					.all()
			).results || []) as Array<{ bahan_id: string; delta_jumlah: number }>);

	const now = new Date().toISOString();
	const actor = session?.username || session?.userId || 'system';
	const guardArgs = [branch, header.id, mutationToken] as const;
	const statements = [
		claimLedgerStatement(rawDb, branch, header.id, expectedRevision, mutationToken),
		...summaryReversal.statements
	];

	for (const mutation of productMutationRows) {
		const restore = -mutation.delta_jumlah;
		// Kalah CAS = tidak insert baris (0 row), bukan insert delta 0.
		// Insert delta 0 melanggar CHECK delta<>0 + trigger void guard
		// sehingga batch lempar raw failure, bukan 409.
		statements.push(
			rawDb
				.prepare(
					`INSERT INTO produk_mutasi (
						id, cabang_id, produk_id, delta_jumlah, stok_setelah, sumber,
						referensi_id, dibuat_oleh, created_at
					) SELECT ?, ?, ?, ?,
						COALESCE((SELECT stok FROM produk WHERE cabang_id = ? AND id = ?), 0) + ?,
						'void', ?, ?, ?
						WHERE EXISTS (
							SELECT 1 FROM buku_kas WHERE cabang_id = ? AND id = ? AND mutation_token = ?
						)`
				)
				.bind(
					crypto.randomUUID(),
					branch,
					mutation.produk_id,
					restore,
					branch,
					mutation.produk_id,
					restore,
					transactionId,
					actor,
					now,
					...guardArgs
				)
		);
	}

	if (usesLegacyProductFallback) {
		// Data sebelum provenance tidak punya ledger produk; fallback persisten tetap terisolasi di sini.
		for (const it of itemRows) {
			if (!it.produk_id) continue;
			statements.push(
				rawDb
					.prepare(
						`UPDATE produk SET stok = COALESCE(stok, 0) + ?, updated_at = ?
						 WHERE cabang_id = ? AND id = ? AND lacak_stok = 1
						 AND EXISTS (SELECT 1 FROM buku_kas WHERE cabang_id = ? AND id = ? AND mutation_token = ?)`
					)
					.bind(it.jumlah, now, branch, it.produk_id, ...guardArgs)
			);
		}
	}

	for (const m of mutasiRows) {
		const restore = -m.delta_jumlah;
		statements.push(
			rawDb
				.prepare(
					`UPDATE bahan SET stok_saat_ini = COALESCE(stok_saat_ini, 0) + ?, updated_at = ?
					 WHERE cabang_id = ? AND id = ?
					 AND EXISTS (SELECT 1 FROM buku_kas WHERE cabang_id = ? AND id = ? AND mutation_token = ?)`
				)
				.bind(restore, now, branch, m.bahan_id, ...guardArgs)
		);
		statements.push(
			rawDb
				.prepare(
					`INSERT INTO bahan_mutasi (
						id, cabang_id, bahan_id, delta_jumlah, stok_setelah, sumber,
						referensi_id, catatan, dibuat_oleh, created_at
					)
					SELECT ?, ?, ?, ?,
						(SELECT stok_saat_ini FROM bahan WHERE cabang_id = ? AND id = ?),
						'void', ?, ?, ?, ?
					WHERE EXISTS (SELECT 1 FROM buku_kas WHERE cabang_id = ? AND id = ? AND mutation_token = ?)`
				)
				.bind(
					crypto.randomUUID(),
					branch,
					m.bahan_id,
					restore,
					branch,
					m.bahan_id,
					transactionId,
					`Void transaksi ${transactionId}`.slice(0, 160),
					actor,
					now,
					...guardArgs
				)
		);
	}

	statements.push(
		rawDb
			.prepare(
				`INSERT INTO pos_void_markers (cabang_id, transaction_id, idempotency_key, request_fingerprint, actor, created_at)
				SELECT ?, ?, ?, ?, ?, ?
				WHERE EXISTS (SELECT 1 FROM buku_kas WHERE cabang_id = ? AND id = ? AND mutation_token = ?)
				AND NOT EXISTS (SELECT 1 FROM pos_void_markers WHERE cabang_id = ? AND transaction_id = ?)`
			)
			.bind(
				branch,
				transactionId,
				header.idempotency_key ?? null,
				header.request_fingerprint ?? null,
				actor,
				now,
				...guardArgs,
				branch,
				transactionId
			)
	);
	statements.push(
		rawDb
			.prepare(
				`DELETE FROM transaksi_kasir WHERE cabang_id = ? AND transaction_id = ?
				AND EXISTS (SELECT 1 FROM buku_kas WHERE cabang_id = ? AND id = ? AND mutation_token = ?)`
			)
			.bind(branch, transactionId, ...guardArgs)
	);
	statements.push(
		rawDb
			.prepare(`DELETE FROM buku_kas WHERE cabang_id = ? AND id = ? AND mutation_token = ?`)
			.bind(branch, header.id, mutationToken)
	);

	let batchResults: unknown;
	try {
		batchResults = (await rawDb.batch(statements)) as unknown;
	} catch (error) {
		const marker = (await rawDb
			.prepare(
				`SELECT transaction_id FROM pos_void_markers WHERE cabang_id = ? AND transaction_id = ? LIMIT 1`
			)
			.bind(branch, transactionId)
			.first()) as { transaction_id?: string } | null;
		if (marker) return { ok: true, duplicate: true };
		throw error;
	}
	if (batchClaimChanges(batchResults) === 0) {
		const marker = (await rawDb
			.prepare(
				`SELECT transaction_id FROM pos_void_markers WHERE cabang_id = ? AND transaction_id = ? LIMIT 1`
			)
			.bind(branch, transactionId)
			.first()) as { transaction_id?: string } | null;
		if (marker) return { ok: true, duplicate: true };
		throw new DomainError(409, 'Transaksi berubah bersamaan. Muat ulang lalu coba lagi.');
	}

	const restoredProducts = usesLegacyProductFallback
		? itemRows.filter((item) => item.produk_id).length
		: productMutationRows.length;
	if (restoredProducts || mutasiRows.length) notifyMenuChanged(platform, normalizeBranch(branch));
	await publish(platform, branch, 'transaksi_kasir', 'delete', { transaction_id: transactionId });
	await publish(platform, branch, 'buku_kas', 'delete', { transaction_id: transactionId });
	await auditDataChange(rawDb, branch, session, 'transaksi_kasir', 'void', null, {
		transaction_id: transactionId,
		restored_products: restoredProducts,
		restored_bahan: mutasiRows.length,
		legacy_product_fallback: usesLegacyProductFallback,
		restored_from_archive: restoredFromArchive
	});

	return { ok: true };
}

// KENAPA: route HTTP hanya boleh auth + parse + respons; resolusi DB milik
// boundary server agar route tidak masuk allowlist import DB langsung.
export function listTransaksiKasirForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	filter: TransaksiKasirFilter,
	limit: number,
	cursor: { sortValue: string; id: string } | null,
	cursorPagination: boolean
) {
	return getTransaksiKasirList(
		getRawDb(platform, branch),
		branch,
		filter,
		limit,
		cursor,
		cursorPagination
	);
}

export function voidTransaksiKasirForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	transactionId: string
) {
	return voidTransaksiKasir(getRawDb(platform, branch), branch, session, platform, transactionId);
}
