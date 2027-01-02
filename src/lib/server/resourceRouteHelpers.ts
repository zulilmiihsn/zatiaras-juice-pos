import { error as kitError } from '@sveltejs/kit';
import {
	defaultErrorCodeForStatus,
	DomainError,
	type ApprovedErrorCode
} from '$lib/server/domainError';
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
 * Lempar `HttpError` SvelteKit dengan body terstruktur `{ message, code }` memakai kode
 * error terapproved agar kontrak error API selalu konsisten.
 */
export function apiKitError(status: number, message: string, code?: ApprovedErrorCode): never {
	throw kitError(status, {
		message,
		code: code ?? defaultErrorCodeForStatus(status)
	});
}

/**
 * Body JSON untuk route tier A (`kitError`). JSON rusak 400, terlalu besar 413; isi yang
 * bukan objek tetap divalidasi caller. Kembalian nullable agar caller memeriksa bentuknya.
 */
export async function parseBody<T = WriteBody>(
	request: Request,
	options: { allowEmpty?: boolean } = {}
): Promise<T | null> {
	try {
		return ((await readJsonBody(request, undefined, options)) ?? null) as T | null;
	} catch (cause) {
		if (cause instanceof RequestBodyError) {
			throw kitError(cause.status, { message: cause.message, code: cause.code });
		}
		throw cause;
	}
}

/**
 * Petakan `DomainError` dari service/use-case ke `HttpError` SvelteKit di boundary route HTTP.
 */
export function httpErrorFromDomain(cause: unknown): never {
	if (cause instanceof DomainError) {
		throw kitError(cause.status, {
			message: cause.message,
			code: cause.code,
			...(cause.retryAfterSeconds !== undefined
				? { retryAfterSeconds: cause.retryAfterSeconds }
				: {}),
			...(cause.details !== undefined ? { details: cause.details } : {})
		});
	}
	let current = cause;
	for (let depth = 0; depth < 5 && current instanceof Error; depth++, current = current.cause) {
		if (current.message.includes('KIOS_INVENTORY_FENCED'))
			apiKitError(409, 'Stok cabang dikelola oleh koordinator kios. Muat ulang lalu coba lagi.');
	}
	throw cause;
}
