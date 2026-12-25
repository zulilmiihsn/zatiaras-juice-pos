import { and, asc, desc, eq, gte, like, lt, lte, gt, or, sql, type SQL } from 'drizzle-orm';
import { bukuKas } from '$lib/database/schema';
import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from '$lib/server/branchResolver';
import { getDb, getRawDb, publish, auditDataChange } from '$lib/server/dataApiHelpers';
import { toCursorPage } from '$lib/server/dataPagination';
import { webOrderIdFromKey } from '$lib/utils/webOrderKey';
import { sanitizeUpdatePayload } from '$lib/server/payloadFields';
import { containsPosLedger, POS_LEDGER_ROUTE_MESSAGE } from '$lib/server/ledgerPolicy';
import {
	validateManualLedgerRows,
	validateManualLedgerPatch,
	validateExpectedLedgerRevision
} from '$lib/server/ledgerValidation';
import { newMutationToken, batchClaimChanges } from '$lib/server/ledgerCas';
import { DomainError } from '$lib/server/domainError';
import { CATAT_FINGERPRINT, commitShiftCatat, prepareCatat } from '$lib/server/catatLedger';
import { submitKioskCatat } from '$lib/server/kiosk/kioskCatat';
import { hasKioskFence } from '$lib/server/kiosk/kioskFence';
import { rentangHariWitaUtc } from '$lib/utils/dateTime';

export type Database = ReturnType<typeof getDb>;
export type SessionUser = App.Locals['authSession'];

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
/** Menyisipkan baris buku_kas dengan verifikasi ledger dan deduplikasi ID. */
export async function insertBukuKasRows(
	db: Database,
	rawDb: D1Database,
	branch: BranchContext,
	session: SessionUser,
	platform: App.Platform | undefined,
	rows: Array<Record<string, unknown>>,
	queuedCatat = false
) {
	if (containsPosLedger(rows)) throw new DomainError(409, POS_LEDGER_ROUTE_MESSAGE);
	for (const row of rows) {
		for (const k of ['revision', 'mutation_token']) delete (row as Record<string, unknown>)[k];
	}

	// Validasi seluruh batch sebelum tulis apa pun: satu baris invalid
	// menolak seluruh batch tanpa mutasi. Tanpa fallback 0.
	const validRows = validateManualLedgerRows(rows);
	if (new Set(validRows.map((row) => row.id)).size !== validRows.length)
		throw new DomainError(409, 'ID catatan kas tidak boleh berulang dalam satu pengiriman.');

	// The first online attempt and an offline retry must share the same write authority.
	const shiftBound = validRows.some((row) => row.sumber === 'catat' && row.id_sesi_toko != null);
	if (
		session?.role === 'kasir' &&
		validRows.some((row) => row.sumber === 'catat' && row.id_sesi_toko == null)
	)
		throw new DomainError(409, 'Kasir hanya dapat mencatat pada shift aktif.');
	if (queuedCatat || shiftBound) {
		if (validRows.length !== 1 || !session)
			throw new DomainError(400, 'Kirim satu catatan shift per permintaan.');
		const command = prepareCatat(branch, session, validRows[0]);
		const result = (await hasKioskFence(rawDb, branch))
			? await submitKioskCatat(platform, branch, command)
			: await commitShiftCatat(rawDb, platform, branch, command, false);
		return { ...result, data: validRows };
	}

	const inserted = await db
		.insert(bukuKas)
		.values(
			(validRows as (typeof bukuKas.$inferInsert)[]).map((row) => ({
				...row,
				cabang_id: branch
			}))
		)
		.onConflictDoNothing({ target: [bukuKas.cabang_id, bukuKas.id] })
		.returning({ id: bukuKas.id, transaction_id: bukuKas.transaction_id });
	const first = inserted[0];
	if (!first) return { ok: true, data: validRows, duplicate: true };

	await publish(platform, branch, 'buku_kas', 'insert', {
		id: first.id,
		transaction_id: first.transaction_id ?? undefined
	});
	await auditDataChange(rawDb, branch, session, 'buku_kas', 'insert', first.id, {
		count: inserted.length,
		transaction_id: first.transaction_id
	});
	return { ok: true, data: validRows };
}

type ShiftReference = { id_sesi_toko?: string; request_fingerprint?: string };

async function guardShiftCorrection(
	db: D1Database,
	branch: string,
	row: ShiftReference,
	deleting: boolean
) {
	if (!row.id_sesi_toko || !row.request_fingerprint?.startsWith(CATAT_FINGERPRINT)) return;
	// Don't erase the replay key during an open shift or change the coordinator's drawer in D1.
	const active = await db
		.prepare('SELECT kiosk_managed FROM sesi_toko WHERE cabang_id = ? AND id = ? AND is_active = 1')
		.bind(branch, row.id_sesi_toko)
		.first<{ kiosk_managed: number }>();
	if (active && (deleting || active.kiosk_managed))
		throw new DomainError(
			409,
			'Catatan shift aktif. Buat catatan pembalik atau koreksi setelah tutup toko.'
		);
}

/**
 * Memperbarui baris buku_kas secara atomik, termasuk penyesuaian ringkasan harian jika transaksi POS.
 */
export async function updateBukuKasRow(
	db: Database,
	rawDb: D1Database,
	branch: string,
	session: SessionUser,
	platform: App.Platform | undefined,
	id: string,
	payload: Record<string, unknown>
) {
	const existing = (await rawDb
		.prepare(
			'SELECT id, sumber, tipe, jenis, transaction_id, nominal, waktu, metode_bayar, revision, id_sesi_toko, request_fingerprint FROM buku_kas WHERE cabang_id = ? AND id = ? LIMIT 1'
		)
		.bind(branch, String(id))
		.first()) as
		| ({
				id: string;
				sumber?: string;
				tipe?: string;
				jenis?: string;
				transaction_id?: string;
				nominal?: number;
				waktu?: string;
				metode_bayar?: string;
				revision?: number | null;
		  } & ShiftReference)
		| null;
	if (!existing) throw new DomainError(404, 'Entri buku kas tidak ditemukan');

	const isPos = String(existing.sumber || '').toLowerCase() === 'pos';
	const payloadKeys = Object.keys(payload).filter((k) => k !== 'updated_at');
	const isOnlyUpdatingPaymentMethod = payloadKeys.length === 1 && payloadKeys[0] === 'metode_bayar';

	if (isPos && !isOnlyUpdatingPaymentMethod) {
		throw new DomainError(409, POS_LEDGER_ROUTE_MESSAGE);
	}
	if (containsPosLedger([payload])) {
		throw new DomainError(409, POS_LEDGER_ROUTE_MESSAGE);
	}

	if (isPos && isOnlyUpdatingPaymentMethod) {
		const oldMethod =
			String(existing.metode_bayar || '').toLowerCase() === 'tunai' ? 'tunai' : 'non-tunai';
		const newMethod =
			String(payload.metode_bayar || '').toLowerCase() === 'tunai' ? 'tunai' : 'non-tunai';

		if (oldMethod === newMethod) return { ok: true, duplicate: true };
		if (existing.transaction_id) {
			const siblings = (await rawDb
				.prepare(
					`SELECT COUNT(*) AS n FROM buku_kas WHERE cabang_id = ? AND transaction_id = ? AND sumber = 'pos'`
				)
				.bind(branch, existing.transaction_id)
				.first()) as { n?: number } | null;
			if (Number(siblings?.n ?? 1) > 1)
				throw new DomainError(409, 'Transaksi legacy tidak konsisten');
		}
		const expectedRevision = Number(existing.revision ?? 0);
		const mutationToken = newMutationToken();
		const now = new Date().toISOString();
		const guardArgs = [branch, existing.id, mutationToken] as const;
		const statements = [
			rawDb
				.prepare(
					`UPDATE buku_kas SET metode_bayar = ?, revision = revision + 1, mutation_token = ?, updated_at = ?
					 WHERE cabang_id = ? AND id = ? AND sumber = 'pos' AND revision = ?`
				)
				.bind(newMethod, mutationToken, now, branch, existing.id, expectedRevision)
		];

		const gross = Number(existing.nominal || 0);
		const salesDateRow = (await rawDb
			.prepare("SELECT date(datetime(?, '+8 hours')) AS tanggal_penjualan")
			.bind(existing.waktu || now)
			.first()) as { tanggal_penjualan?: string } | null;
		const salesDate = salesDateRow?.tanggal_penjualan;
		const guardSql = `AND EXISTS (SELECT 1 FROM buku_kas WHERE cabang_id = ? AND id = ? AND mutation_token = ?)`;

		if (salesDate && gross > 0) {
			if (newMethod === 'non-tunai') {
				statements.push(
					rawDb
						.prepare(
							`UPDATE ringkasan_penjualan_harian SET
								penjualan_tunai = MAX(0, penjualan_tunai - ?),
								penjualan_nontunai = penjualan_nontunai + ?,
								updated_at = ?
							WHERE cabang_id = ? AND tanggal_penjualan = ? ${guardSql}`
						)
						.bind(gross, gross, now, branch, salesDate, ...guardArgs)
				);
			} else {
				statements.push(
					rawDb
						.prepare(
							`UPDATE ringkasan_penjualan_harian SET
								penjualan_nontunai = MAX(0, penjualan_nontunai - ?),
								penjualan_tunai = penjualan_tunai + ?,
								updated_at = ?
							WHERE cabang_id = ? AND tanggal_penjualan = ? ${guardSql}`
						)
						.bind(gross, gross, now, branch, salesDate, ...guardArgs)
				);
			}

			if (existing.transaction_id) {
				const products =
					(
						(await rawDb
							.prepare(
								`SELECT COALESCE(produk_id, 'custom:' || nama_produk) AS produk_id,
									COALESCE(SUM(nominal), 0) AS gross
							 FROM transaksi_kasir
							 WHERE cabang_id = ? AND transaction_id = ?
							 GROUP BY COALESCE(produk_id, 'custom:' || nama_produk)`
							)
							.bind(branch, existing.transaction_id)
							.all()) as { results?: Array<{ produk_id?: string; gross?: number }> }
					).results || [];

				for (const p of products) {
					if (!p.produk_id) continue;
					const itemGross = Number(p.gross || 0);
					if (newMethod === 'non-tunai') {
						statements.push(
							rawDb
								.prepare(
									`UPDATE penjualan_produk_harian SET
										penjualan_tunai = MAX(0, penjualan_tunai - ?),
										penjualan_nontunai = penjualan_nontunai + ?,
										updated_at = ?
									WHERE cabang_id = ? AND tanggal_penjualan = ? AND produk_id = ? ${guardSql}`
								)
								.bind(itemGross, itemGross, now, branch, salesDate, p.produk_id, ...guardArgs)
						);
					} else {
						statements.push(
							rawDb
								.prepare(
									`UPDATE penjualan_produk_harian SET
										penjualan_nontunai = MAX(0, penjualan_nontunai - ?),
										penjualan_tunai = penjualan_tunai + ?,
										updated_at = ?
									WHERE cabang_id = ? AND tanggal_penjualan = ? AND produk_id = ? ${guardSql}`
								)
								.bind(itemGross, itemGross, now, branch, salesDate, p.produk_id, ...guardArgs)
						);
					}
				}
			}
		}

		const batchResults = (await rawDb.batch(statements)) as unknown;
		if (batchClaimChanges(batchResults) === 0) {
			const reread = (await rawDb
				.prepare(`SELECT metode_bayar FROM buku_kas WHERE cabang_id = ? AND id = ? LIMIT 1`)
				.bind(branch, existing.id)
				.first()) as { metode_bayar?: string } | null;
			const currentMethod =
				String(reread?.metode_bayar || '').toLowerCase() === 'tunai' ? 'tunai' : 'non-tunai';
			if (reread && currentMethod === newMethod) return { ok: true, duplicate: true };
			throw new DomainError(409, 'Transaksi berubah bersamaan. Muat ulang lalu coba lagi.');
		}

		await publish(platform, branch, 'buku_kas', 'update', {
			id,
			transaction_id: existing.transaction_id
		});
		if (existing.transaction_id) {
			await publish(platform, branch, 'transaksi_kasir', 'update', {
				transaction_id: existing.transaction_id
			});
		}
		await auditDataChange(rawDb, branch, session, 'buku_kas', 'update_metode_bayar', id, {
			transaction_id: existing.transaction_id,
			from: oldMethod,
			to: newMethod
		});
		return { ok: true };
	}

	await guardShiftCorrection(rawDb, branch, existing, false);
	const expectedRevision = validateExpectedLedgerRevision(payload.revision);
	const manualPayload = validateManualLedgerPatch(
		sanitizeUpdatePayload(payload as Partial<typeof bukuKas.$inferInsert>) as Record<
			string,
			unknown
		>,
		{ tipe: existing.tipe, jenis: existing.jenis }
	);
	for (const k of ['revision', 'mutation_token'])
		delete (manualPayload as Record<string, unknown>)[k];
	// Consent binds to the caller's displayed version, not the fresh SELECT above.
	// RETURNING acknowledges this exact guarded write before any publication/audit side effect.
	const updated = await db
		.update(bukuKas)
		.set({ ...manualPayload, revision: sql`revision + 1`, updated_at: new Date().toISOString() })
		.where(
			and(
				eq(bukuKas.cabang_id, branch),
				eq(bukuKas.id, String(id)),
				eq(bukuKas.revision, expectedRevision),
				sql`LOWER(COALESCE(${bukuKas.sumber}, '')) <> 'pos'`
			)
		)
		.returning({ id: bukuKas.id });
	if (updated.length !== 1)
		throw new DomainError(409, 'Transaksi berubah bersamaan. Muat ulang lalu coba lagi.');
	await publish(platform, branch, 'buku_kas', 'update', { id });
	await auditDataChange(rawDb, branch, session, 'buku_kas', 'update', id, {
		fields: Object.keys(payload)
	});
	return { ok: true };
}

/**
 * Menghapus satu baris buku_kas berdasarkan id.
 */
export async function deleteBukuKasRow(
	db: Database,
	rawDb: D1Database,
	branch: string,
	session: SessionUser,
	platform: App.Platform | undefined,
	id: string
) {
	const existing = (await rawDb
		.prepare(
			'SELECT id, sumber, id_sesi_toko, request_fingerprint FROM buku_kas WHERE cabang_id = ? AND id = ? LIMIT 1'
		)
		.bind(branch, String(id))
		.first()) as ({ id: string; sumber?: string } & ShiftReference) | null;
	if (!existing) throw new DomainError(404, 'Entri buku kas tidak ditemukan');
	if (containsPosLedger([existing])) throw new DomainError(409, POS_LEDGER_ROUTE_MESSAGE);
	await guardShiftCorrection(rawDb, branch, existing, true);

	await db.delete(bukuKas).where(and(eq(bukuKas.cabang_id, branch), eq(bukuKas.id, String(id))));
	await publish(platform, branch, 'buku_kas', 'delete', { id });
	await auditDataChange(rawDb, branch, session, 'buku_kas', 'delete', id);
	return { ok: true };
}

/**
 * Menghapus semua baris buku_kas berdasarkan transaction_id.
 */
export async function deleteBukuKasByTransaction(
	db: Database,
	rawDb: D1Database,
	branch: string,
	session: SessionUser,
	platform: App.Platform | undefined,
	transactionId: string
) {
	const existing = ((
		await rawDb
			.prepare(
				'SELECT id, sumber, id_sesi_toko, request_fingerprint FROM buku_kas WHERE cabang_id = ? AND transaction_id = ?'
			)
			.bind(branch, transactionId)
			.all()
	).results || []) as Array<{ id: string; sumber?: string } & ShiftReference>;
	if (existing.length === 0) throw new DomainError(404, 'Entri buku kas tidak ditemukan');
	if (containsPosLedger(existing)) throw new DomainError(409, POS_LEDGER_ROUTE_MESSAGE);
	for (const row of existing) await guardShiftCorrection(rawDb, branch, row, true);

	await db
		.delete(bukuKas)
		.where(and(eq(bukuKas.cabang_id, branch), eq(bukuKas.transaction_id, transactionId)));
	await publish(platform, branch, 'buku_kas', 'delete', { transaction_id: transactionId });
	await auditDataChange(rawDb, branch, session, 'buku_kas', 'delete_by_transaction', null, {
		transaction_id: transactionId
	});
	return { ok: true };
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

export function insertBukuKasRowsForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	rows: Array<Record<string, unknown>>,
	queuedCatat = false
) {
	return insertBukuKasRows(
		getDb(platform, branch),
		getRawDb(platform, branch),
		branch,
		session,
		platform,
		rows,
		queuedCatat
	);
}

export function updateBukuKasRowForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	id: string,
	payload: Record<string, unknown>
) {
	return updateBukuKasRow(
		getDb(platform, branch),
		getRawDb(platform, branch),
		branch,
		session,
		platform,
		id,
		payload
	);
}

export function deleteBukuKasRowForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	id: string
) {
	return deleteBukuKasRow(
		getDb(platform, branch),
		getRawDb(platform, branch),
		branch,
		session,
		platform,
		id
	);
}

export function deleteBukuKasByTransactionForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	transactionId: string
) {
	return deleteBukuKasByTransaction(
		getDb(platform, branch),
		getRawDb(platform, branch),
		branch,
		session,
		platform,
		transactionId
	);
}
