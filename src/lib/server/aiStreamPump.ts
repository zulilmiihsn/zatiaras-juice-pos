/**
 * Primitif transport & pompa aliran AI: deadline POST, pembacaan body JSON
 * terbatas ukuran, abort klien, dan `pumpAiStream` (total + idle timeout).
 */

import { AiGatewayError, buildOpenRouterHeaders, clientAborted } from './aiPolicy';

// Deadline body/stream. Body non-stream dibaca lewat pump yang sama
// dengan stream (deadline, abort klien, reader dibatalkan) dan dibatasi ukuran.
const AI_BODY_MAX_BYTES = 1_000_000;
export const AI_STREAM_TOTAL_MS = 120_000;
export const AI_STREAM_IDLE_MS = 30_000;

export type FetchImpl = typeof fetch;
export type JsonAttempt = { ok: true; data: unknown } | { ok: false; status: number };

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === 'AbortError';
}

/** Lepas koneksi respons yang tidak dipakai (retry/fallback/error) agar tak menggantung. */
export function discardBody(response: Response): void {
	if (response.bodyUsed || response.body?.locked) return;
	response.body?.cancel().catch(() => {
		// Best-effort: koneksi upstream dilepas sebisanya.
	});
}

/**
 * Satu percobaan POST dengan deadline sendiri.
 * AbortError -> UPSTREAM_TIMEOUT (pesan memakai errorLabel, tanpa apiKey).
 * clientSignal (putus klien) diteruskan agar upstream ikut batal.
 */
export async function attemptPost(
	url: string,
	apiKey: string,
	headerTitle: string,
	body: string,
	timeoutMs: number,
	errorLabel: string,
	fetchImpl: FetchImpl,
	clientSignal?: AbortSignal | null
): Promise<Response> {
	// Klien sudah pergi: tak ada panggilan upstream baru.
	if (clientSignal?.aborted) throw clientAborted(errorLabel);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const onClientAbort = () => controller.abort();
	if (clientSignal) {
		if (clientSignal.aborted) controller.abort();
		else clientSignal.addEventListener('abort', onClientAbort, { once: true });
	}
	try {
		return await fetchImpl(url, {
			method: 'POST',
			headers: buildOpenRouterHeaders(apiKey, headerTitle),
			body,
			signal: controller.signal
		});
	} catch (error) {
		if (isAbortError(error)) {
			if (clientSignal?.aborted) throw clientAborted(errorLabel);
			throw new AiGatewayError('UPSTREAM_TIMEOUT', `${errorLabel}: upstream timeout`);
		}
		throw error;
	} finally {
		clearTimeout(timer);
		clientSignal?.removeEventListener('abort', onClientAbort);
	}
}

/**
 * Pompa stream upstream dengan deadline total + idle.
 * - Selesai upstream atau onChunk minta berhenti -> 'done'.
 * - Putus klien -> batalkan reader, kembalikan 'aborted' (tanpa lempar).
 * - Deadline total/idle -> batalkan reader, lempar UPSTREAM_TIMEOUT.
 * - Timer/listener selalu dibersihkan; lock reader dilepas.
 * Retry/fallback di hulu (resilient) tak pernah mengulang stream yang
 * sudah menghasilkan output: pump hanya dipakai untuk respons ok final.
 */
export async function pumpAiStream(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	opts: {
		totalMs?: number;
		idleMs?: number;
		errorLabel: string;
		clientSignal?: AbortSignal | null;
		onChunk: (value: Uint8Array) => boolean | void;
	}
): Promise<'done' | 'aborted'> {
	const totalMs = opts.totalMs ?? AI_STREAM_TOTAL_MS;
	const idleMs = opts.idleMs ?? AI_STREAM_IDLE_MS;
	let idleTimer: ReturnType<typeof setTimeout> | null = null;
	let timeoutError: AiGatewayError | null = null;

	const tripTimeout = () => {
		if (!timeoutError) {
			timeoutError = new AiGatewayError('UPSTREAM_TIMEOUT', `${opts.errorLabel}: upstream timeout`);
		}
		reader.cancel().catch(() => {
			// Best-effort: koneksi upstream dilepas sebisanya.
		});
	};
	const onClientAbort = () => {
		reader.cancel().catch(() => {
			// Best-effort.
		});
	};
	if (opts.clientSignal) {
		if (opts.clientSignal.aborted) {
			// Klien pergi sebelum pompa mulai: upstream tetap harus dilepas.
			onClientAbort();
			reader.releaseLock();
			return 'aborted';
		}
		opts.clientSignal.addEventListener('abort', onClientAbort, { once: true });
	}

	const armIdle = () => {
		if (idleTimer) clearTimeout(idleTimer);
		idleTimer = setTimeout(tripTimeout, idleMs);
	};

	const totalTimer = setTimeout(tripTimeout, totalMs);

	try {
		armIdle();
		while (true) {
			let read: ReadableStreamReadResult<Uint8Array>;
			try {
				read = await reader.read();
			} catch (error) {
				if (timeoutError) throw timeoutError;
				if (opts.clientSignal?.aborted || isAbortError(error)) {
					return 'aborted';
				}
				throw error;
			}
			// Cancel membuat read pending selesai; deadline menang atas done.
			if (timeoutError) throw timeoutError;
			if (opts.clientSignal?.aborted) return 'aborted';
			if (read.done) return 'done';
			armIdle();
			const stop = opts.onChunk(read.value);
			if (stop === true) {
				// Sisa aliran tidak dibaca lagi: lepas koneksi upstream.
				reader.cancel().catch(() => {
					// Best-effort.
				});
				return 'done';
			}
		}
	} finally {
		clearTimeout(totalTimer);
		if (idleTimer) clearTimeout(idleTimer);
		opts.clientSignal?.removeEventListener('abort', onClientAbort);
		try {
			reader.releaseLock();
		} catch {
			// Sudah dilepas pemanggil lain.
		}
	}
}

/**
 * Satu percobaan non-stream end-to-end dengan satu deadline absolut:
 * respons awal paling lama timeoutMs, sisa waktu untuk body lewat pumpAiStream
 * (reader dibatalkan saat timeout/putus klien), batas ukuran, dan parse JSON.
 * Respons gagal dibatalkan.
 */
export async function attemptJson(
	url: string,
	apiKey: string,
	headerTitle: string,
	body: string,
	timeoutMs: number,
	errorLabel: string,
	fetchImpl: FetchImpl,
	clientSignal: AbortSignal | null,
	deadline: number
): Promise<JsonAttempt> {
	const timeout = () => new AiGatewayError('UPSTREAM_TIMEOUT', `${errorLabel}: upstream timeout`);
	if (Date.now() >= deadline) throw timeout();
	const response = await attemptPost(
		url,
		apiKey,
		headerTitle,
		body,
		Math.min(timeoutMs, deadline - Date.now()),
		errorLabel,
		fetchImpl,
		clientSignal
	);
	if (!response.ok) {
		discardBody(response);
		return { ok: false, status: response.status };
	}
	const invalid = () =>
		new AiGatewayError('INVALID_RESPONSE', `${errorLabel}: respons upstream tidak valid`);
	if (!response.body) throw invalid();
	const remaining = deadline - Date.now();
	if (remaining <= 0) {
		discardBody(response);
		throw timeout();
	}
	const chunks: Uint8Array[] = [];
	let size = 0;
	const outcome = await pumpAiStream(response.body.getReader(), {
		totalMs: remaining,
		idleMs: remaining,
		errorLabel,
		clientSignal,
		onChunk: (value) => {
			size += value.byteLength;
			chunks.push(value);
			return size > AI_BODY_MAX_BYTES;
		}
	});
	if (outcome === 'aborted') throw clientAborted(errorLabel);
	if (size > AI_BODY_MAX_BYTES) throw invalid();
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	try {
		return { ok: true, data: JSON.parse(new TextDecoder().decode(bytes)) as unknown };
	} catch {
		throw invalid();
	}
}
