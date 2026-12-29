import { isRecipeId, isRecipeVersion, MAX_RESEP_ROWS } from '../../utils/recipeVersion';
import { DomainError } from '../domainError';

const MAX_ROWS = 50;
const MAX_TARGET_IDS = 100;

const MAX_NAME_LEN = 120;

export interface KioskProdukInsertRow {
	id: string;
	nama: string;
	harga: number;
	harga_jumbo: number | null;
	gambar: string | null;
	kategori_id: string | null;
	tipe: string;
	deskripsi: string | null;
	ekstra_ids: Array<string | number>;
	is_active: 0 | 1;
	created_at: string;
	updated_at: string;
}

export interface KioskProdukUpdateFields {
	nama?: string;
	harga?: number;
	harga_jumbo?: number | null;
	gambar?: string | null;
	kategori_id?: string | null;
	tipe?: string;
	deskripsi?: string | null;
	ekstra_ids?: Array<string | number>;
	is_active?: 0 | 1;
	updated_at?: string;
}

/** Takaran dasar dipakai untuk pengurangan stok kios; takaran biasa untuk tampilan form. */
export interface KioskResepRow {
	id: string;
	bahan_id: string;
	porsi: 'reguler' | 'jumbo';
	jumlah_per_item: number;
	satuan_resep: string | null;
	jumlah_dasar_per_item: number;
}

export type KioskCatalogCommand =
	| { action: 'insert'; rows: KioskProdukInsertRow[] }
	| {
			action: 'recipe';
			produk_id: string;
			expected_recipe_version: string;
			rows: KioskResepRow[];
			fields: KioskProdukUpdateFields & { updated_at: string };
	  }
	| {
			action: 'update';
			target: { id?: string; ids?: string[]; kategori_id?: string };
			fields: KioskProdukUpdateFields;
	  }
	| { action: 'deactivate'; id: string; updated_at: string };

function toActiveFlag(value: unknown, fallback: 0 | 1 = 1): 0 | 1 {
	if (value === undefined) return fallback;
	if (value === true || value === 1) return 1;
	if (value === false || value === 0) return 0;
	throw new DomainError(400, 'Status aktif produk tidak valid', 'VALIDATION_ERROR');
}

function toEkstraIds(value: unknown): Array<string | number> {
	if (value === undefined || value === null) return [];
	let parsed = value;
	if (typeof parsed === 'string') {
		try {
			parsed = JSON.parse(parsed);
		} catch {
			throw new DomainError(400, 'Daftar ekstra produk tidak valid', 'VALIDATION_ERROR');
		}
	}
	if (
		!Array.isArray(parsed) ||
		parsed.some((item) => typeof item !== 'string' && typeof item !== 'number')
	) {
		throw new DomainError(400, 'Daftar ekstra produk tidak valid', 'VALIDATION_ERROR');
	}
	return parsed;
}

function toNullableString(value: unknown, maxLen: number, label: string): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value !== 'string' || value.length > maxLen) {
		throw new DomainError(400, `${label} tidak valid`, 'VALIDATION_ERROR');
	}
	return value;
}

export function toRequiredId(value: unknown, label = 'id'): string {
	if (typeof value !== 'string' || !value.trim() || value.trim().length > 128) {
		throw new DomainError(400, `${label} tidak valid`, 'VALIDATION_ERROR');
	}
	return value.trim();
}

function toPositivePrice(value: unknown, label: string): number {
	const num = Number(value);
	if (!Number.isFinite(num) || num <= 0) {
		throw new DomainError(400, `${label} harus lebih besar dari 0`, 'VALIDATION_ERROR');
	}
	return num;
}

function toNullablePositivePrice(value: unknown): number | null {
	if (value === undefined || value === null || value === '') return null;
	return toPositivePrice(value, 'Harga jumbo');
}

function parseInsertRow(raw: unknown, nowIso: string): KioskProdukInsertRow {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new DomainError(400, 'Baris produk tidak valid', 'VALIDATION_ERROR');
	}
	const row = raw as Record<string, unknown>;
	if (row.lacak_stok === true || Number(row.lacak_stok) === 1) {
		throw new DomainError(
			409,
			'Produk baru dengan pelacakan stok aktif memerlukan rekonsiliasi stok.',
			'VALIDATION_ERROR'
		);
	}
	if (row.lacak_bahan === true || Number(row.lacak_bahan) === 1) {
		throw new DomainError(
			409,
			'Produk baru dengan pelacakan bahan aktif memerlukan rekonsiliasi stok.',
			'VALIDATION_ERROR'
		);
	}
	const nama = typeof row.nama === 'string' ? row.nama.trim() : '';
	if (!nama || nama.length > MAX_NAME_LEN) {
		throw new DomainError(
			400,
			'Nama produk wajib diisi (maksimal 120 karakter)',
			'VALIDATION_ERROR'
		);
	}
	const tipeRaw = typeof row.tipe === 'string' && row.tipe.trim() ? row.tipe.trim() : 'minuman';
	if (tipeRaw.length > 64) {
		throw new DomainError(400, 'Tipe produk tidak valid', 'VALIDATION_ERROR');
	}
	return {
		id: toRequiredId(row.id),
		nama,
		harga: toPositivePrice(row.harga, 'Harga produk'),
		harga_jumbo: toNullablePositivePrice(row.harga_jumbo),
		gambar: toNullableString(row.gambar, 512, 'Gambar produk'),
		kategori_id: toNullableString(row.kategori_id, 128, 'Kategori produk'),
		tipe: tipeRaw,
		deskripsi: toNullableString(row.deskripsi, 1000, 'Deskripsi produk'),
		ekstra_ids: toEkstraIds(row.ekstra_ids),
		is_active: toActiveFlag(row.is_active, 1),
		created_at:
			typeof row.created_at === 'string' && row.created_at.trim() ? row.created_at : nowIso,
		updated_at:
			typeof row.updated_at === 'string' && row.updated_at.trim() ? row.updated_at : nowIso
	};
}

function parseResepRow(raw: unknown): KioskResepRow {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new DomainError(400, 'Baris resep tidak valid', 'VALIDATION_ERROR');
	}
	const row = raw as Record<string, unknown>;
	const porsi =
		typeof row.porsi === 'string' && row.porsi.trim() ? row.porsi.trim().toLowerCase() : 'reguler';
	if (porsi !== 'reguler' && porsi !== 'jumbo') {
		throw new DomainError(
			400,
			`Porsi resep tidak valid (harus reguler atau jumbo): ${porsi}`,
			'VALIDATION_ERROR'
		);
	}
	const jumlah = toPositivePrice(row.jumlah_per_item, 'Takaran resep');
	return {
		id: toRequiredId(row.id),
		bahan_id: toRequiredId(row.bahan_id, 'bahan_id'),
		porsi,
		jumlah_per_item: jumlah,
		satuan_resep: toNullableString(row.satuan_resep, 64, 'Satuan resep'),
		jumlah_dasar_per_item: toPositivePrice(
			row.jumlah_dasar_per_item ?? jumlah,
			'Takaran dasar resep'
		)
	};
}

function parseUpdateFields(
	raw: unknown,
	nowIso: string
): KioskProdukUpdateFields & { updated_at: string } {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new DomainError(400, 'Data pembaruan produk tidak valid', 'VALIDATION_ERROR');
	}
	const obj = raw as Record<string, unknown>;
	if ('lacak_stok' in obj || 'stok' in obj || 'lacak_bahan' in obj) {
		throw new DomainError(
			409,
			'Pengaturan stok atau bahan produk tidak boleh diubah lewat jalur katalog.',
			'VALIDATION_ERROR'
		);
	}
	const out: KioskProdukUpdateFields = {};
	if (obj.nama !== undefined) {
		const nama = typeof obj.nama === 'string' ? obj.nama.trim() : '';
		if (!nama || nama.length > MAX_NAME_LEN) {
			throw new DomainError(400, 'Nama produk tidak valid', 'VALIDATION_ERROR');
		}
		out.nama = nama;
	}
	if (obj.harga !== undefined) out.harga = toPositivePrice(obj.harga, 'Harga produk');
	if (obj.harga_jumbo !== undefined) out.harga_jumbo = toNullablePositivePrice(obj.harga_jumbo);
	if (obj.gambar !== undefined) out.gambar = toNullableString(obj.gambar, 512, 'Gambar produk');
	if (obj.kategori_id !== undefined)
		out.kategori_id = toNullableString(obj.kategori_id, 128, 'Kategori produk');
	if (obj.tipe !== undefined) {
		if (typeof obj.tipe !== 'string' || !obj.tipe.trim() || obj.tipe.length > 64) {
			throw new DomainError(400, 'Tipe produk tidak valid', 'VALIDATION_ERROR');
		}
		out.tipe = obj.tipe.trim();
	}
	if (obj.deskripsi !== undefined)
		out.deskripsi = toNullableString(obj.deskripsi, 1000, 'Deskripsi produk');
	if (obj.ekstra_ids !== undefined) out.ekstra_ids = toEkstraIds(obj.ekstra_ids);
	if (obj.is_active !== undefined) out.is_active = toActiveFlag(obj.is_active);
	if (Object.keys(out).length === 0) {
		throw new DomainError(400, 'Tidak ada data katalog yang diperbarui', 'VALIDATION_ERROR');
	}
	return {
		...out,
		updated_at:
			typeof obj.updated_at === 'string' && obj.updated_at.trim() ? obj.updated_at : nowIso
	};
}

export function parseKioskCatalogCommand(raw: unknown, nowIso: string): KioskCatalogCommand {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new DomainError(400, 'Perintah katalog tidak valid', 'VALIDATION_ERROR');
	}
	const input = raw as Record<string, unknown>;
	if (input.action === 'insert') {
		if (!Array.isArray(input.rows) || input.rows.length === 0 || input.rows.length > MAX_ROWS) {
			throw new DomainError(400, 'Jumlah baris produk tidak valid', 'VALIDATION_ERROR');
		}
		const rows = input.rows.map((row) => parseInsertRow(row, nowIso));
		if (new Set(rows.map((r) => r.id)).size !== rows.length) {
			throw new DomainError(400, 'ID produk dalam satu permintaan tidak boleh ganda');
		}
		return { action: 'insert', rows };
	}
	if (input.action === 'recipe') {
		if (
			!Array.isArray(input.rows) ||
			input.rows.length === 0 ||
			input.rows.length > MAX_RESEP_ROWS
		) {
			throw new DomainError(400, 'Jumlah baris resep tidak valid', 'VALIDATION_ERROR');
		}
		if (!isRecipeVersion(input.expected_recipe_version))
			throw new DomainError(409, 'Versi resep diperlukan. Muat ulang menu.');
		const rows = input.rows.map(parseResepRow);
		if (
			rows.some(({ id }) => !isRecipeId(id)) ||
			new Set(rows.map(({ id }) => id)).size !== rows.length
		)
			throw new DomainError(400, 'ID resep tidak valid', 'VALIDATION_ERROR');
		if (new Set(rows.map((r) => `${r.bahan_id}:${r.porsi}`)).size !== rows.length) {
			throw new DomainError(
				400,
				'Resep duplikat untuk bahan pada porsi yang sama',
				'VALIDATION_ERROR'
			);
		}
		return {
			action: 'recipe',
			produk_id: toRequiredId(input.produk_id, 'produk_id'),
			expected_recipe_version: input.expected_recipe_version,
			rows,
			fields: parseUpdateFields(input.fields, nowIso)
		};
	}
	if (input.action === 'update') {
		const targetRaw = input.target as Record<string, unknown> | undefined;
		if (!targetRaw || typeof targetRaw !== 'object' || Array.isArray(targetRaw)) {
			throw new DomainError(400, 'Target pembaruan produk tidak valid', 'VALIDATION_ERROR');
		}
		const fields = parseUpdateFields(input.fields, nowIso);
		if (targetRaw.id !== undefined) {
			return { action: 'update', target: { id: toRequiredId(targetRaw.id) }, fields };
		}
		if (targetRaw.ids !== undefined) {
			if (
				!Array.isArray(targetRaw.ids) ||
				targetRaw.ids.length === 0 ||
				targetRaw.ids.length > MAX_TARGET_IDS
			) {
				throw new DomainError(400, 'Daftar ID produk tidak valid', 'VALIDATION_ERROR');
			}
			const ids = targetRaw.ids.map((id) => toRequiredId(id));
			return { action: 'update', target: { ids }, fields };
		}
		if (targetRaw.kategori_id !== undefined) {
			return {
				action: 'update',
				target: { kategori_id: toRequiredId(targetRaw.kategori_id, 'kategori_id') },
				fields
			};
		}
		throw new DomainError(400, 'id, ids, atau kategori_id diperlukan', 'VALIDATION_ERROR');
	}
	if (input.action === 'deactivate') {
		return {
			action: 'deactivate',
			id: toRequiredId(input.id),
			updated_at:
				typeof input.updated_at === 'string' && input.updated_at.trim() ? input.updated_at : nowIso
		};
	}
	throw new DomainError(400, 'Aksi katalog tidak dikenal', 'VALIDATION_ERROR');
}
