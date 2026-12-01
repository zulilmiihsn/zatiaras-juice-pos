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
 * Petakan `DomainError` dari service/use-case ke `HttpError` SvelteKit di boundary route HTTP.
 */
export function httpErrorFromDomain(cause: unknown): never {
	if (cause instanceof DomainError) {
		throw kitError(cause.status, cause.message);
	}
	throw cause;
}
