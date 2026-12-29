import { and, eq, sql } from 'drizzle-orm';
import { bukuKas } from '$lib/database/schema';
import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from '$lib/server/branchResolver';
import { getDb, getRawDb, publish, auditDataChange } from '$lib/server/dataApiHelpers';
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
import { type Database } from './bukuKasQueries';
export {
	type Database,
	getBukuKasList,
	getOrderHistoryForBranch,
	getBukuKasListForBranch
} from './bukuKasQueries';

export type SessionUser = App.Locals['authSession'];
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
