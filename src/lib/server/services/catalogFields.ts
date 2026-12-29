import { kategori, produk, tambahan } from '$lib/database/schema';
import { DomainError } from '$lib/server/domainError';

const CATALOG_NAME_MAX = 120;

export const PRODUK_SELECT_COLUMNS = {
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

export const KATEGORI_SELECT_COLUMNS = {
	id: kategori.id,
	cabang_id: kategori.cabang_id,
	nama: kategori.nama,
	deskripsi: kategori.deskripsi,
	is_active: kategori.is_active,
	created_at: kategori.created_at,
	updated_at: kategori.updated_at
};

export const TAMBAHAN_SELECT_COLUMNS = {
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

export const PRODUK_INSERT_COLUMNS = [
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

export const PRODUK_UPDATE_COLUMNS = [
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

export const KATEGORI_INSERT_COLUMNS = [
	'id',
	'nama',
	'deskripsi',
	'is_active',
	'created_at',
	'updated_at'
] as const;

export const KATEGORI_UPDATE_COLUMNS = ['nama', 'deskripsi', 'is_active', 'updated_at'] as const;

export const TAMBAHAN_INSERT_COLUMNS = [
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

export const TAMBAHAN_UPDATE_COLUMNS = [
	'nama',
	'harga',
	'bahan_id',
	'jumlah_bahan',
	'satuan_resep',
	'jumlah_dasar_per_item',
	'is_active',
	'updated_at'
] as const;

export function requireNonEmptyId(id: unknown, label = 'ID'): string {
	if (typeof id !== 'string' || id.trim().length === 0) {
		throw new DomainError(400, `${label} tidak valid`, 'VALIDATION_ERROR');
	}
	return id.trim();
}

export function assertUpdatePayloadObject(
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
