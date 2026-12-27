import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { kategori, produk, resepProduk, tambahan } from '$lib/database/schema';
import type { BranchContext } from '$lib/server/branchResolver';
import { auditDataChange, getDb, getRawDb, publish } from '$lib/server/dataApiHelpers';
import { DomainError } from '$lib/server/domainError';
import { publishBranchEvent } from '$lib/server/realtimePublisher';
import { hasKioskFence } from '$lib/server/kiosk/kioskFence';
import {
	DELETED_PRODUCT_TYPE,
	requestKioskCatalogCommand
} from '$lib/server/kiosk/kioskCatalogCommand';
import { pickColumns, sanitizeUpdatePayload } from '$lib/server/payloadFields';

export type SessionUser = App.Locals['authSession'];

const CATALOG_NAME_MAX = 120;

const PRODUK_SELECT_COLUMNS = {
	id: produk.id,
	cabang_id: produk.cabang_id,
	nama: produk.nama,
	harga: produk.harga,
	harga_jumbo: produk.harga_jumbo,
	stok: produk.stok,
	lacak_stok: produk.lacak_stok,
	lacak_bahan: produk.lacak_bahan,
	gambar: produk.gambar,
	kategori_id: produk.kategori_id,
	tipe: produk.tipe,
	deskripsi: produk.deskripsi,
	ekstra_ids: produk.ekstra_ids,
	is_active: produk.is_active,
	created_at: produk.created_at,
	updated_at: produk.updated_at
};

const KATEGORI_SELECT_COLUMNS = {
	id: kategori.id,
	cabang_id: kategori.cabang_id,
	nama: kategori.nama,
	deskripsi: kategori.deskripsi,
	is_active: kategori.is_active,
	created_at: kategori.created_at,
	updated_at: kategori.updated_at
};

const TAMBAHAN_SELECT_COLUMNS = {
	id: tambahan.id,
	cabang_id: tambahan.cabang_id,
	nama: tambahan.nama,
	harga: tambahan.harga,
	bahan_id: tambahan.bahan_id,
	jumlah_bahan: tambahan.jumlah_bahan,
	satuan_resep: tambahan.satuan_resep,
	jumlah_dasar_per_item: tambahan.jumlah_dasar_per_item,
	is_active: tambahan.is_active,
	created_at: tambahan.created_at,
	updated_at: tambahan.updated_at
};

const PRODUK_INSERT_COLUMNS = [
	'id',
	'nama',
	'harga',
	'harga_jumbo',
	'lacak_bahan',
	'gambar',
	'kategori_id',
	'tipe',
	'deskripsi',
	'ekstra_ids',
	'is_active',
	'created_at',
	'updated_at'
] as const;

const PRODUK_UPDATE_COLUMNS = [
	'nama',
	'harga',
	'harga_jumbo',
	'lacak_bahan',
	'gambar',
	'kategori_id',
	'tipe',
	'deskripsi',
	'ekstra_ids',
	'is_active',
	'updated_at'
] as const;

const KATEGORI_INSERT_COLUMNS = [
	'id',
	'nama',
	'deskripsi',
	'is_active',
	'created_at',
	'updated_at'
] as const;

const KATEGORI_UPDATE_COLUMNS = ['nama', 'deskripsi', 'is_active', 'updated_at'] as const;

const TAMBAHAN_INSERT_COLUMNS = [
	'id',
	'nama',
	'harga',
	'bahan_id',
	'jumlah_bahan',
	'satuan_resep',
	'jumlah_dasar_per_item',
	'is_active',
	'created_at',
	'updated_at'
] as const;

const TAMBAHAN_UPDATE_COLUMNS = [
	'nama',
	'harga',
	'bahan_id',
	'jumlah_bahan',
	'satuan_resep',
	'jumlah_dasar_per_item',
	'is_active',
	'updated_at'
] as const;

function requireNonEmptyId(id: unknown, label = 'ID'): string {
	if (typeof id !== 'string' || id.trim().length === 0) {
		throw new DomainError(400, `${label} tidak valid`, 'VALIDATION_ERROR');
	}
	return id.trim();
}

function assertUpdatePayloadObject(
	rawPayload: unknown
): asserts rawPayload is Record<string, unknown> {
	if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
		throw new DomainError(400, 'Payload tidak valid', 'VALIDATION_ERROR');
	}
}

export function rejectDirectStockWrite(row: Record<string, unknown>): void {
	if (Object.hasOwn(row, 'stok') || Object.hasOwn(row, 'lacak_stok')) {
		throw new DomainError(409, 'Stok produk hanya dapat diubah lewat penyimpanan produk terpadu');
	}
}

/**
 * Validasi field katalog (produk/kategori/tambahan) di server. UI sudah memvalidasi,
 * tetapi route menerima JSON langsung: harga wajib rupiah >= 0 dan nama teks wajar.
 */
export function assertCatalogFields(
	row: Record<string, unknown>,
	options: { requireName: boolean; requireHarga?: boolean }
): void {
	if (options.requireName || Object.hasOwn(row, 'nama')) {
		const nama = typeof row.nama === 'string' ? row.nama.trim() : '';
		if (!nama || nama.length > CATALOG_NAME_MAX) {
			throw new DomainError(400, `Nama wajib diisi (maksimal ${CATALOG_NAME_MAX} karakter)`);
		}
	}
	if (options.requireHarga && !Object.hasOwn(row, 'harga')) {
		throw new DomainError(400, 'Field harga wajib diisi dan harus angka rupiah >= 0');
	}
	for (const key of ['harga', 'harga_jumbo']) {
		if (!Object.hasOwn(row, key)) continue;
		const value = row[key];
		if (key === 'harga_jumbo' && value === null) continue;
		if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
			throw new DomainError(400, `Field ${key} harus angka rupiah >= 0`);
		}
	}
}

export async function getProdukListForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	limit: number
) {
	const db = getDb(platform, branch);
	return db
		.select(PRODUK_SELECT_COLUMNS)
		.from(produk)
		.where(and(eq(produk.cabang_id, branch), sql`${produk.tipe} IS NOT ${DELETED_PRODUCT_TYPE}`))
		.orderBy(desc(produk.created_at))
		.limit(limit);
}

export async function insertProdukRowsForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	rows: Array<Record<string, unknown>>
) {
	if (rows.length === 0) {
		throw new DomainError(400, 'Payload tidak valid', 'VALIDATION_ERROR');
	}
	rows.forEach(rejectDirectStockWrite);
	for (const row of rows) assertCatalogFields(row, { requireName: true, requireHarga: true });
	const scopedRows: Array<Record<string, unknown>> = rows.map((row) => ({
		...pickColumns(row, PRODUK_INSERT_COLUMNS),
		cabang_id: branch
	}));

	const db = getDb(platform, branch);
	const rawDb = getRawDb(platform, branch);
	if (await hasKioskFence(rawDb, branch)) {
		const preparedRows: Array<Record<string, unknown>> = scopedRows.map((row) => ({
			...row,
			id: typeof row.id === 'string' && row.id.trim() ? row.id.trim() : crypto.randomUUID()
		}));
		await requestKioskCatalogCommand(platform, branch, { action: 'insert', rows: preparedRows });
		// The outbox invalidates the storefront once its D1 projection is readable.
		await publishBranchEvent(platform?.env, branch, 'produk', 'insert', {
			id: preparedRows[0]?.id as string
		});
		await auditDataChange(
			rawDb,
			branch,
			session,
			'produk',
			'insert',
			preparedRows[0]?.id as string | number | null | undefined,
			{ count: preparedRows.length, coordinated: true }
		);
		return { ok: true, data: preparedRows };
	}
	await db.insert(produk).values(scopedRows as (typeof produk.$inferInsert)[]);
	await publish(platform, branch, 'produk', 'insert', { id: scopedRows[0]?.id });
	await auditDataChange(
		rawDb,
		branch,
		session,
		'produk',
		'insert',
		scopedRows[0]?.id as string | number | null | undefined,
		{ count: scopedRows.length }
	);
	return { ok: true, data: scopedRows };
}

export async function updateProdukForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	where:
		| {
				id?: string | number;
				ids?: string;
				kategori_id?: string | number;
		  }
		| undefined,
	rawPayload: Record<string, unknown>
) {
	const { id, ids, kategori_id: kategoriId } = where || {};
	let productIds: string[] | undefined;
	if (ids !== undefined) {
		if (typeof ids !== 'string') {
			throw new DomainError(400, 'Parameter ids tidak valid', 'VALIDATION_ERROR');
		}
		productIds = ids
			.split(',')
			.map((value) => value.trim())
			.filter(Boolean);
		if (productIds.length === 0) {
			throw new DomainError(400, 'Parameter ids tidak valid', 'VALIDATION_ERROR');
		}
	}

	let resolvedId: string | undefined;
	let resolvedKategoriId: string | undefined;
	if (id !== undefined) {
		resolvedId = requireNonEmptyId(id);
	} else if (!productIds && kategoriId !== undefined) {
		resolvedKategoriId = requireNonEmptyId(kategoriId, 'kategori_id');
	} else if (!productIds) {
		throw new DomainError(400, 'id, ids, atau kategori_id diperlukan', 'VALIDATION_ERROR');
	}

	assertUpdatePayloadObject(rawPayload);
	rejectDirectStockWrite(rawPayload);
	const payload = sanitizeUpdatePayload(pickColumns(rawPayload, PRODUK_UPDATE_COLUMNS)) as Partial<
		typeof produk.$inferInsert
	>;
	if (!Object.values(payload).some((value) => value !== undefined)) {
		throw new DomainError(400, 'Tidak ada data yang diperbarui', 'VALIDATION_ERROR');
	}
	assertCatalogFields(payload, { requireName: false });

	const db = getDb(platform, branch);
	const rawDb = getRawDb(platform, branch);
	if (await hasKioskFence(rawDb, branch)) {
		const target =
			resolvedId !== undefined
				? { id: resolvedId }
				: productIds
					? { ids: productIds }
					: { kategori_id: resolvedKategoriId };
		await requestKioskCatalogCommand(platform, branch, {
			action: 'update',
			target,
			fields: payload
		});
		await publishBranchEvent(
			platform?.env,
			branch,
			'produk',
			'update',
			resolvedId !== undefined ? { id: resolvedId } : undefined
		);
		await auditDataChange(
			rawDb,
			branch,
			session,
			'produk',
			resolvedId !== undefined ? 'update' : 'bulk_update',
			resolvedId ?? null,
			{
				...(productIds && resolvedId === undefined ? { ids: productIds } : {}),
				...(resolvedKategoriId !== undefined && resolvedId === undefined
					? { kategori_id: resolvedKategoriId }
					: {}),
				fields: Object.keys(payload),
				coordinated: true
			}
		);
		return { ok: true };
	}

	if (productIds && resolvedId === undefined) {
		await db
			.update(produk)
			.set(payload)
			.where(and(eq(produk.cabang_id, branch), inArray(produk.id, productIds)));
		await publish(platform, branch, 'produk', 'update');
		await auditDataChange(rawDb, branch, session, 'produk', 'bulk_update', null, {
			ids: productIds,
			fields: Object.keys(payload)
		});
		return { ok: true };
	}

	if (resolvedKategoriId !== undefined && resolvedId === undefined) {
		await db
			.update(produk)
			.set(payload)
			.where(and(eq(produk.cabang_id, branch), eq(produk.kategori_id, resolvedKategoriId)));
		await publish(platform, branch, 'produk', 'update');
		await auditDataChange(rawDb, branch, session, 'produk', 'bulk_update', null, {
			kategori_id: resolvedKategoriId,
			fields: Object.keys(payload)
		});
		return { ok: true };
	}

	await db
		.update(produk)
		.set(payload)
		.where(and(eq(produk.cabang_id, branch), eq(produk.id, resolvedId!)));
	await publish(platform, branch, 'produk', 'update', { id: resolvedId });
	await auditDataChange(rawDb, branch, session, 'produk', 'update', resolvedId, {
		fields: Object.keys(payload)
	});
	return { ok: true };
}

export async function deleteProdukForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	id: string
) {
	const validId = requireNonEmptyId(id);
	const db = getDb(platform, branch);
	const rawDb = getRawDb(platform, branch);
	if (await hasKioskFence(rawDb, branch)) {
		await requestKioskCatalogCommand(platform, branch, {
			action: 'deactivate',
			id: validId,
			updated_at: new Date().toISOString()
		});
		await publishBranchEvent(platform?.env, branch, 'produk', 'update', { id: validId });
		await auditDataChange(rawDb, branch, session, 'produk', 'deactivate', validId, {
			coordinated: true
		});
		return { ok: true, deactivated: true };
	}
	// Resep produk ikut terhapus dalam batch yang sama.
	await db.batch([
		db
			.delete(resepProduk)
			.where(and(eq(resepProduk.cabang_id, branch), eq(resepProduk.produk_id, validId))),
		db.delete(produk).where(and(eq(produk.cabang_id, branch), eq(produk.id, validId)))
	]);
	await publish(platform, branch, 'produk', 'delete', { id: validId });
	await auditDataChange(rawDb, branch, session, 'produk', 'delete', validId);
	return { ok: true };
}

export async function getKategoriListForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	limit: number
) {
	const db = getDb(platform, branch);
	return db
		.select(KATEGORI_SELECT_COLUMNS)
		.from(kategori)
		.where(eq(kategori.cabang_id, branch))
		.orderBy(desc(kategori.created_at))
		.limit(limit);
}

export async function insertKategoriRowsForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	rows: Array<Record<string, unknown>>
) {
	if (rows.length === 0) {
		throw new DomainError(400, 'Payload tidak valid', 'VALIDATION_ERROR');
	}
	for (const row of rows) assertCatalogFields(row, { requireName: true });
	const scopedRows: Array<Record<string, unknown>> = rows.map((row) => ({
		...pickColumns(row, KATEGORI_INSERT_COLUMNS),
		cabang_id: branch
	}));

	const db = getDb(platform, branch);
	const rawDb = getRawDb(platform, branch);
	await db.insert(kategori).values(scopedRows as (typeof kategori.$inferInsert)[]);
	await publish(platform, branch, 'kategori', 'insert', { id: scopedRows[0]?.id });
	await auditDataChange(
		rawDb,
		branch,
		session,
		'kategori',
		'insert',
		scopedRows[0]?.id as string | number | null | undefined,
		{ count: scopedRows.length }
	);
	return { ok: true, data: scopedRows };
}

export async function updateKategoriRowForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	id: string,
	rawPayload: Record<string, unknown>
) {
	const validId = requireNonEmptyId(id);
	assertUpdatePayloadObject(rawPayload);
	const payload = sanitizeUpdatePayload(pickColumns(rawPayload, KATEGORI_UPDATE_COLUMNS));
	if (!Object.values(payload).some((value) => value !== undefined)) {
		throw new DomainError(400, 'Tidak ada data yang diperbarui', 'VALIDATION_ERROR');
	}
	assertCatalogFields(payload, { requireName: false });

	const db = getDb(platform, branch);
	const rawDb = getRawDb(platform, branch);
	await db
		.update(kategori)
		.set(payload as Partial<typeof kategori.$inferInsert>)
		.where(and(eq(kategori.cabang_id, branch), eq(kategori.id, validId)));
	await publish(platform, branch, 'kategori', 'update', { id: validId });
	await auditDataChange(rawDb, branch, session, 'kategori', 'update', validId, {
		fields: Object.keys(payload)
	});
	return { ok: true };
}

export async function deleteKategoriRowForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	id: string
) {
	const validId = requireNonEmptyId(id);
	const db = getDb(platform, branch);
	const rawDb = getRawDb(platform, branch);
	// Lepas produk dari kategori dan hapus kategori dalam satu batch atomik.
	await db.batch([
		db
			.update(produk)
			.set({ kategori_id: null })
			.where(and(eq(produk.cabang_id, branch), eq(produk.kategori_id, validId))),
		db.delete(kategori).where(and(eq(kategori.cabang_id, branch), eq(kategori.id, validId)))
	]);
	await publish(platform, branch, 'kategori', 'delete', { id: validId });
	await auditDataChange(rawDb, branch, session, 'kategori', 'delete', validId);
	return { ok: true };
}

export async function getTambahanListForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	limit: number
) {
	const db = getDb(platform, branch);
	return db
		.select(TAMBAHAN_SELECT_COLUMNS)
		.from(tambahan)
		.where(eq(tambahan.cabang_id, branch))
		.orderBy(desc(tambahan.created_at))
		.limit(limit);
}

export async function insertTambahanRowsForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	rows: Array<Record<string, unknown>>
) {
	if (rows.length === 0) {
		throw new DomainError(400, 'Payload tidak valid', 'VALIDATION_ERROR');
	}
	for (const row of rows) assertCatalogFields(row, { requireName: true, requireHarga: true });
	const scopedRows: Array<Record<string, unknown>> = rows.map((row) => ({
		...pickColumns(row, TAMBAHAN_INSERT_COLUMNS),
		cabang_id: branch
	}));

	const db = getDb(platform, branch);
	const rawDb = getRawDb(platform, branch);
	await db.insert(tambahan).values(scopedRows as (typeof tambahan.$inferInsert)[]);
	await publish(platform, branch, 'tambahan', 'insert', { id: scopedRows[0]?.id });
	await auditDataChange(
		rawDb,
		branch,
		session,
		'tambahan',
		'insert',
		scopedRows[0]?.id as string | number | null | undefined,
		{ count: scopedRows.length }
	);
	return { ok: true, data: scopedRows };
}

export async function updateTambahanRowForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	id: string,
	rawPayload: Record<string, unknown>
) {
	const validId = requireNonEmptyId(id);
	assertUpdatePayloadObject(rawPayload);
	const payload = sanitizeUpdatePayload(pickColumns(rawPayload, TAMBAHAN_UPDATE_COLUMNS));
	if (!Object.values(payload).some((value) => value !== undefined)) {
		throw new DomainError(400, 'Tidak ada data yang diperbarui', 'VALIDATION_ERROR');
	}
	assertCatalogFields(payload, { requireName: false });

	const db = getDb(platform, branch);
	const rawDb = getRawDb(platform, branch);
	await db
		.update(tambahan)
		.set(payload as Partial<typeof tambahan.$inferInsert>)
		.where(and(eq(tambahan.cabang_id, branch), eq(tambahan.id, validId)));
	await publish(platform, branch, 'tambahan', 'update', { id: validId });
	await auditDataChange(rawDb, branch, session, 'tambahan', 'update', validId, {
		fields: Object.keys(payload)
	});
	return { ok: true };
}

export async function deleteTambahanRowForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	id: string
) {
	const validId = requireNonEmptyId(id);
	const db = getDb(platform, branch);
	const rawDb = getRawDb(platform, branch);
	await db.delete(tambahan).where(and(eq(tambahan.cabang_id, branch), eq(tambahan.id, validId)));
	await publish(platform, branch, 'tambahan', 'delete', { id: validId });
	await auditDataChange(rawDb, branch, session, 'tambahan', 'delete', validId);
	return { ok: true };
}
