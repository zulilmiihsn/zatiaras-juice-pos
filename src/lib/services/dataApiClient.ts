import { selectedBranch } from '$lib/stores/selectedBranch.svelte';
import { parseApiError } from '$lib/utils/errorHandling';
import { fetchWithCsrfRetry } from '$lib/utils/csrf';
import { cacheOrchestrator } from '$lib/utils/cacheOrchestrator';
import { refreshBus } from '$lib/utils/refreshBus';

export type DataRecord = Record<string, unknown>;

export type DataPage<T> = {
	data: T[];
	nextCursor: string | null;
	hasMore: boolean;
};

type DataMutationResult<T extends DataRecord = DataRecord> = {
	ok: boolean;
	data?: T[];
	duplicate?: boolean;
	pending_sync?: boolean;
};

const PAGE_SIZE = 200;

function currentBranch(): string {
	return selectedBranch.value || 'default';
}

export class DataApiError extends Error {
	constructor(
		message: string,
		readonly status: number
	) {
		super(message);
	}
}

async function parseError(response: Response, operation: string): Promise<Error> {
	const detail = await parseApiError(response, `HTTP ${response.status}`);
	return new DataApiError(`${operation} gagal: ${detail}`, response.status);
}

function isDataRecord(value: unknown): value is DataRecord {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRows<T extends DataRecord>(value: unknown, operation: string): T[] {
	if (!Array.isArray(value) || !value.every(isDataRecord)) {
		throw new Error(`${operation} gagal: format respons data tidak valid`);
	}
	return value as T[];
}

function parsePage<T extends DataRecord>(value: unknown, operation: string): DataPage<T> {
	if (!isDataRecord(value)) throw new Error(`${operation} gagal: format halaman tidak valid`);
	const data = parseRows<T>(value.data, operation);
	if (value.nextCursor !== null && typeof value.nextCursor !== 'string') {
		throw new Error(`${operation} gagal: cursor tidak valid`);
	}
	if (typeof value.hasMore !== 'boolean') {
		throw new Error(`${operation} gagal: status pagination tidak valid`);
	}
	return { data, nextCursor: value.nextCursor, hasMore: value.hasMore };
}

function parseMutation<T extends DataRecord>(
	value: unknown,
	operation: string
): DataMutationResult<T> {
	if (!isDataRecord(value) || typeof value.ok !== 'boolean') {
		throw new Error(`${operation} gagal: format respons mutasi tidak valid`);
	}
	let data: T[] | undefined;
	if (value.data !== undefined) {
		if (isDataRecord(value.data)) data = [value.data as T];
		else if (Array.isArray(value.data) && value.data.every(isDataRecord)) data = value.data as T[];
		else throw new Error(`${operation} gagal: data mutasi tidak valid`);
	}
	if (value.duplicate !== undefined && typeof value.duplicate !== 'boolean') {
		throw new Error(`${operation} gagal: status duplikat tidak valid`);
	}
	if (value.pending_sync !== undefined && typeof value.pending_sync !== 'boolean')
		throw new Error(`${operation} gagal: status sinkronisasi tidak valid`);
	return {
		ok: value.ok,
		data,
		duplicate: value.duplicate as boolean | undefined,
		...(value.pending_sync === undefined ? {} : { pending_sync: value.pending_sync })
	};
}

// ─── Table → per-resource URL map ────────────────────────────────────────
// Resource route RESTful pengganti god endpoint /api/data.
// Tambahkan entry di sini saat tabel baru ditambahkan.

const READ_ROUTES = {
	produk: '/api/produk',
	kategori: '/api/kategori',
	tambahan: '/api/tambahan',
	bahan: '/api/bahan',
	resep_produk: '/api/resep-produk',
	bahan_mutasi: '/api/bahan-mutasi',
	hpp_settings: '/api/hpp-settings',
	buku_kas: '/api/buku-kas',
	transaksi_kasir: '/api/transaksi-kasir',
	sesi_toko: '/api/sesi-toko',
	pengaturan: '/api/pengaturan',
	// Virtual reads (aggregate/dashboard)
	riwayat_pesanan: '/api/pos/history',
	dashboard_stats: '/api/dashboard/stats',
	weekly_income_summary: '/api/dashboard/weekly',
	best_sellers_summary: '/api/dashboard/best-sellers',
	pos_kas_7hari: '/api/dashboard/pos-kas-7hari',
	laporan_aggregate: '/api/reports/aggregate'
} as const;

const WRITE_ROUTES = {
	produk: '/api/produk',
	kategori: '/api/kategori',
	tambahan: '/api/tambahan',
	bahan: '/api/bahan',
	resep_produk: '/api/resep-produk',
	bahan_mutasi: '/api/bahan-mutasi',
	hpp_settings: '/api/hpp-settings',
	buku_kas: '/api/buku-kas',
	transaksi_kasir: '/api/transaksi-kasir',
	sesi_toko: '/api/sesi-toko',
	pengaturan: '/api/pengaturan'
} as const;

export type ReadResource = keyof typeof READ_ROUTES;
export type WriteResource = keyof typeof WRITE_ROUTES;
export type PaginatedReadResource = 'buku_kas' | 'transaksi_kasir' | 'riwayat_pesanan';

// ─── GET helpers ──────────────────────────────────────────────────────────

/**
 * Ambil data dari per-resource GET route.
 * Params di-pass sebagai query string (tanpa `table` — sudah ada di URL).
 * `branch` tetap disertakan karena beberapa route menggunakannya.
 */
export async function dbGet<T extends DataRecord = DataRecord>(
	table: ReadResource,
	params: Record<string, string> = {},
	branch?: string,
	observe?: (response: Response) => void
): Promise<T[]> {
	const url = READ_ROUTES[table];
	if (!url) throw new Error(`[dataApiClient] dbGet: unknown table "${table}"`);
	// Cabang eksplisit hasil capture sekali di caller.
	// Tanpa argumen, fallback malas ke cabang aktif (perilaku lama).
	const qs = new URLSearchParams({ branch: branch ?? currentBranch(), ...params }).toString();
	// Tanpa no-store, browser boleh menyajikan respons GET heuristik basi
	// (terbukti E2E: fulfill/respons lama menimpa fetch cabang baru).
	const response = await fetch(`${url}?${qs}`, { cache: 'no-store' });
	observe?.(response);
	if (!response.ok) throw await parseError(response, `GET ${table}`);
	return parseRows<T>(await response.json(), `GET ${table}`);
}

export const dbGetStrict = dbGet;

/**
 * Ambil satu halaman cursor-paginated dari per-resource GET route.
 * Khusus buku_kas, transaksi_kasir, dan riwayat_pesanan.
 */
export async function dbGetPage<T extends DataRecord = DataRecord>(
	table: PaginatedReadResource,
	params: Record<string, string> = {},
	cursor?: string | null,
	branch?: string,
	observe?: (response: Response) => void
): Promise<DataPage<T>> {
	const url = READ_ROUTES[table];
	if (!url) throw new Error(`[dataApiClient] dbGetPage: unknown table "${table}"`);
	const query = new URLSearchParams({
		branch: branch ?? currentBranch(),
		...params,
		pagination: 'cursor',
		limit: params.limit || String(PAGE_SIZE)
	});
	if (cursor) query.set('cursor', cursor);

	const response = await fetch(`${url}?${query.toString()}`, { cache: 'no-store' });
	observe?.(response);
	if (!response.ok) throw await parseError(response, `GET ${table} page`);
	return parsePage<T>(await response.json(), `GET ${table} page`);
}

// ─── POST (write) helper ───────────────────────────────────────────────────

/**
 * Kirim operasi tulis ke per-resource RESTful route.
 * - action='insert'   → POST ke /api/<resource>
 * - action='update'   → PATCH ke /api/<resource> (where clause via body)
 * - action='delete'   → DELETE ke /api/<resource> (where clause via query param)
 *
 * Body shape disesuaikan agar kompatibel dengan format WriteBody di server.
 */
export async function dbPost<T extends DataRecord = DataRecord>(
	table: WriteResource,
	action: 'insert' | 'update' | 'delete',
	payload: DataRecord | DataRecord[],
	where?: Record<string, string>,
	branch?: string
): Promise<DataMutationResult<T>> {
	const url = WRITE_ROUTES[table];
	if (!url) throw new Error(`[dataApiClient] dbPost: unknown table "${table}"`);

	if (action === 'insert') {
		const response = await fetchWithCsrfRetry(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ payload, branch: branch ?? currentBranch() })
		});
		if (!response.ok) throw await parseError(response, `POST ${table}/insert`);
		const result = parseMutation<T>(await response.json(), `POST ${table}/insert`);
		if (!result.ok) return result;
		// Cache failure must not turn a confirmed write into another queued transaction.
		try {
			await cacheOrchestrator.invalidateCacheOnChange(table);
		} catch (cause) {
			if (table !== 'buku_kas') throw cause;
		}
		if (table === 'bahan' || table === 'bahan_mutasi') refreshBus.emit('stok');
		return result;
	}

	if (action === 'update') {
		const response = await fetchWithCsrfRetry(url, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ payload, branch: currentBranch(), where })
		});
		if (!response.ok) throw await parseError(response, `PATCH ${table}`);
		await cacheOrchestrator.invalidateCacheOnChange(table);
		if (table === 'bahan' || table === 'bahan_mutasi') refreshBus.emit('stok');
		return parseMutation<T>(await response.json(), `PATCH ${table}`);
	}

	// action === 'delete' — where clause lewat query param (seperti di route DELETE handler).
	const qs = new URLSearchParams({ branch: currentBranch(), ...where }).toString();
	const response = await fetchWithCsrfRetry(`${url}?${qs}`, { method: 'DELETE' });
	if (!response.ok) throw await parseError(response, `DELETE ${table}`);
	await cacheOrchestrator.invalidateCacheOnChange(table);
	if (table === 'bahan' || table === 'bahan_mutasi') refreshBus.emit('stok');
	return parseMutation<T>(await response.json(), `DELETE ${table}`);
}
