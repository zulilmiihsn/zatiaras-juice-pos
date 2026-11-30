import { error as kitError } from '@sveltejs/kit';
import { DomainError } from '$lib/server/domainError';
import { readJsonBody, RequestBodyError } from '$lib/server/requestBody';

/** Body tulis (POST/PATCH/DELETE): mengikuti bentuk lama dbPost({ table, action, payload, where, branch }). */
export type WriteBody = {
	payload?: Record<string, unknown> | Record<string, unknown>[];
	branch?: string;
	where?: {
		id?: string | number;
		ids?: string;
		transaction_id?: string;
		kategori_id?: string | number;
		produk_id?: string | number;
		bahan_id?: string | number;
	};
};

/**
 * Body JSON untuk route tier A (`kitError`). JSON rusak 400, terlalu besar 413; isi yang
 * bukan objek tetap divalidasi caller. Kembalian nullable agar caller memeriksa bentuknya.
 */
export async function parseBody<T = WriteBody>(request: Request): Promise<T | null> {
	try {
		return ((await readJsonBody(request)) ?? null) as T | null;
	} catch (cause) {
		if (cause instanceof RequestBodyError) throw kitError(cause.status, cause.message);
		throw cause;
	}
}

/**
 * Kunci immutable yang TIDAK boleh diubah lewat UPDATE: identitas baris (`id`) dan
 * scope tenant (`cabang_id`). Tanpa ini, PATCH yang spread payload mentah ke `.set()`
 * memungkinkan mass-assignment — caller bisa memindah baris ke cabang/tenant lain.
 */
const IMMUTABLE_UPDATE_KEYS = ['cabang_id', 'id'] as const;

/**
 * Buang kunci scoping immutable dari payload UPDATE. WAJIB dipakai di semua PATCH
 * sebelum `.set()` agar `cabang_id`/`id` tidak bisa ditimpa caller.
 */
export function sanitizeUpdatePayload<T extends Record<string, unknown>>(payload: T): Partial<T> {
	const clean: Record<string, unknown> = { ...payload };
	for (const key of IMMUTABLE_UPDATE_KEYS) delete clean[key];
	return clean as Partial<T>;
}

/**
 * Petakan `DomainError` dari service/use-case ke `HttpError` SvelteKit di boundary route HTTP.
 */
export function httpErrorFromDomain(cause: unknown): never {
	if (cause instanceof DomainError) {
		throw kitError(cause.status, cause.message);
	}
	throw cause;
}
