/**
 * OpenRouter gateway khusus server — satu-satunya tempat yang boleh memanggil
 * upstream AI. Menegakkan timeout, fallback model, dan typed error.
 *
 * Batasan:
 * - Tidak import SvelteKit, store, atau browser global. Murni fetch + timer.
 * - API key tidak pernah masuk pesan error.
 * - Tiap percobaan (primary, retry tanpa tools, tiap fallback) punya deadline
 *   respons awal sendiri; body non-stream dibaca via pumpAiStream (deadline,
 *   abort klien, batas ukuran). Respons yang tak dipakai dibatalkan.
 * - Aliran stream diikat pumpAiStream (deadline total + idle + abort klien).
 * - Urutan fallback, retry tanpa tools, dan fallback `|| ''` dipertahankan
 *   dari perilaku route lama agar parity terjaga.
 */

import { DomainError } from './domainError';

export interface AiChatMessage {
	role: 'system' | 'user' | 'assistant';
	content: string;
}

export interface AiTool {
	type: string;
	[key: string]: unknown;
}

type AiGatewayErrorCode =
	| 'UPSTREAM_TIMEOUT'
	| 'UPSTREAM_ERROR'
	| 'INVALID_RESPONSE'
	/** Klien memutus permintaan; bukan kegagalan provider. */
	| 'CLIENT_ABORTED'
	/** Budget pemilik Rp 0; model/tool berbayar ditolak sebelum request. */
	| 'PAID_AI_REFUSED';

export class AiGatewayError extends DomainError {
	override readonly code: AiGatewayErrorCode;
	readonly model?: string;

	constructor(
		code: AiGatewayErrorCode,
		message: string,
		options?: { status?: number; model?: string }
	) {
		const fallbackStatus =
			code === 'UPSTREAM_TIMEOUT'
				? 504
				: code === 'CLIENT_ABORTED'
					? 499
					: code === 'PAID_AI_REFUSED'
						? 500
						: 502;
		super(options?.status ?? fallbackStatus, message, { code });
		this.name = 'AiGatewayError';
		this.code = code;
		this.model = options?.model;
	}
}

/**
 * Pesan publik tetap per kelas error. Teks mentah provider/
 * Error tak pernah jadi respons publik. Kode respons tetap dalam
 * registry kontrak (SERVER_ERROR); status membedakan retryability
 * (504 timeout, 502 upstream, 500 tak dikenal) — UI memperlakukan
 * semua 5xx seragam sehingga kompatibel.
 */
export function publicAiErrorMessage(error: unknown): string {
	if (error instanceof AiGatewayError) {
		if (error.code === 'UPSTREAM_TIMEOUT') {
			return 'Asisten AI kehabisan waktu. Silakan coba lagi.';
		}
		if (error.code === 'INVALID_RESPONSE') {
			return 'Respons AI tidak valid. Silakan coba lagi.';
		}
		return 'Asisten AI sementara tidak dapat merespons. Silakan coba lagi.';
	}
	return 'Terjadi kesalahan saat memproses pertanyaan. Silakan coba lagi.';
}

export function publicAiErrorStatus(error: unknown): number {
	if (error instanceof AiGatewayError) {
		if (error.code === 'UPSTREAM_TIMEOUT') return 504;
		// Klien sudah pergi; status hanya untuk log akses (konvensi 499).
		if (error.code === 'CLIENT_ABORTED') return 499;
		// Salah konfigurasi server, bukan kegagalan provider.
		if (error.code === 'PAID_AI_REFUSED') return 500;
		return 502;
	}
	return 500;
}

const SENSITIVE_LOG_PATTERNS = [
	/sk-[A-Za-z0-9\-_]{4,}/g,
	/Bearer\s+[A-Za-z0-9\-_.~+/=]+/g,
	/OPENROUTER_API_KEY\s*[:=]\s*\S+/gi,
	/\bpassword\s*[:=]\s*\S+/gi
];

/**
 * Redaksi untuk log server: pola kredensial disamarkan,
 * panjang dibatasi. Pesan error mentah tak boleh lolos utuh ke log.
 */
export function redactForLog(value: unknown, maxLength = 500): string {
	const text = value instanceof Error ? `${value.name}: ${value.message}` : String(value ?? '');
	let redacted = text;
	for (const pattern of SENSITIVE_LOG_PATTERNS) {
		pattern.lastIndex = 0;
		redacted = redacted.replace(pattern, '[redacted]');
	}
	return redacted.slice(0, maxLength);
}

interface AiChatOptions {
	title: string;
	maxTokens: number;
	temperature: number;
	/** Model resolved (route meneruskan default dari env). */
	model: string;
	fallbacks?: string[];
	tools?: AiTool[];
	errorLabel: string;
	timeoutMs?: number;
	/** Anggaran total non-stream lintas retry/fallback (default AI_CALL_BUDGET_MS). */
	budgetMs?: number;
	/** Sinyal putus klien: diteruskan agar upstream ikut batal. */
	clientSignal?: AbortSignal | null;
}

export const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_TIMEOUT_MS = 25_000;
/**
 * Budget AI pemilik Rp 0, jadi hanya model `:free`
 * spesifik. Router `openrouter/free` tidak dipakai karena memilih model acak, termasuk
 * model content-safety yang menjawab "User Safety: safe". ling-3.0-flash-fin:free sudah
 * dihapus OpenRouter. Daftar gratis berubah-ubah: cek ulang saat model hilang.
 */
export const DEFAULT_AI_MODEL = 'nvidia/nemotron-3-super-120b-a12b:free';
export const AI_FALLBACK_MODELS = [
	'nvidia/nemotron-3.5-lightning:free',
	'google/gemma-4-31b-it:free'
];

export function isFreeModel(model: string): boolean {
	return /^[\w.-]+\/[\w.-]+:free$/.test(model);
}

/** Tool server OpenRouter (`openrouter:*`, mis. web_search) ditagih per pemakaian. */
function isPaidTool(tool: AiTool): boolean {
	return String(tool?.type ?? '').startsWith('openrouter:');
}

let warnedPaidModel = false;
/**
 * Override env (AI_MODEL/OPENROUTER_MODEL, urut prioritas): kandidat `:free` spesifik pertama
 * yang menang; kandidat berbayar dilewati (peringatan sekali), lalu default gratis.
 */
export function resolveAiModel(...candidates: Array<string | undefined>): string {
	for (const candidate of candidates) {
		if (!candidate) continue;
		if (isFreeModel(candidate)) return candidate;
		if (!warnedPaidModel) {
			warnedPaidModel = true;
			console.warn('[ai] model terkonfigurasi bukan model :free spesifik; dilewati');
		}
	}
	return DEFAULT_AI_MODEL;
}

/** Penolakan budget adalah salah konfigurasi: selalu diteruskan, tak pernah ditelan fallback. */
export function isBudgetRefusal(error: unknown): boolean {
	return error instanceof AiGatewayError && error.code === 'PAID_AI_REFUSED';
}
// Deadline body/stream. Body non-stream dibaca lewat pump yang sama
// dengan stream (deadline, abort klien, reader dibatalkan) dan dibatasi ukuran.
const AI_BODY_MAX_BYTES = 1_000_000;
// Anggaran total satu panggilan non-stream lintas retry/fallback.
const AI_CALL_BUDGET_MS = 60_000;
export const AI_STREAM_TOTAL_MS = 120_000;
export const AI_STREAM_IDLE_MS = 30_000;

type FetchImpl = typeof fetch;

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === 'AbortError';
}

function headers(apiKey: string, title: string): Record<string, string> {
	return {
		Authorization: `Bearer ${apiKey}`,
		'Content-Type': 'application/json',
		'HTTP-Referer': 'https://zatiaraspos.com',
		'X-Title': title
	};
}

function chatPayload(
	model: string,
	messages: AiChatMessage[],
	opts: Pick<AiChatOptions, 'maxTokens' | 'temperature' | 'tools'>,
	withTools: boolean,
	stream: boolean
): string {
	// Setiap body request lewat sini: satu titik penegakan budget Rp 0.
	if (!isFreeModel(model))
		throw new AiGatewayError('PAID_AI_REFUSED', 'Model AI berbayar ditolak (budget Rp 0)', {
			model
		});
	if (withTools && opts.tools?.some(isPaidTool))
		throw new AiGatewayError('PAID_AI_REFUSED', 'Tool AI berbayar ditolak (budget Rp 0)', {
			model
		});
	const payload: Record<string, unknown> = {
		model,
		messages,
		max_tokens: opts.maxTokens,
		temperature: opts.temperature,
		// Model reasoning gratis menghabiskan max_tokens untuk berpikir lalu
		// mengembalikan content null. Matikan reasoning agar token dipakai untuk jawaban.
		reasoning: { enabled: false }
	};
	if (withTools && opts.tools && opts.tools.length > 0) {
		payload.tools = opts.tools;
	}
	if (stream) payload.stream = true;
	return JSON.stringify(payload);
}

/**
 * Satu percobaan POST dengan deadline sendiri.
 * AbortError -> UPSTREAM_TIMEOUT (pesan memakai errorLabel, tanpa apiKey).
 * clientSignal (putus klien) diteruskan agar upstream ikut batal.
 */
async function attemptPost(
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
			headers: headers(apiKey, headerTitle),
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

function hasTools(tools?: AiTool[]): boolean {
	return !!tools && tools.length > 0;
}

function extractContent(data: unknown): string | null {
	if (typeof data !== 'object' || data === null || !('choices' in data)) return null;
	const choices = (data as { choices: unknown }).choices;
	if (!Array.isArray(choices)) return null;
	const first = choices[0];
	if (typeof first !== 'object' || first === null || !('message' in first)) return null;
	const message = (first as { message: unknown }).message;
	if (typeof message !== 'object' || message === null || !('content' in message)) return null;
	const content = (message as { content: unknown }).content;
	return typeof content === 'string' ? content : null;
}

function clientAborted(errorLabel: string): AiGatewayError {
	return new AiGatewayError('CLIENT_ABORTED', `${errorLabel}: klien membatalkan permintaan`);
}

/** Lepas koneksi respons yang tidak dipakai (retry/fallback/error) agar tak menggantung. */
function discardBody(response: Response): void {
	if (response.bodyUsed || response.body?.locked) return;
	response.body?.cancel().catch(() => {
		// Best-effort: koneksi upstream dilepas sebisanya.
	});
}

type JsonAttempt = { ok: true; data: unknown } | { ok: false; status: number };

/**
 * Satu percobaan non-stream end-to-end dengan satu deadline absolut:
 * respons awal paling lama timeoutMs, sisa waktu untuk body lewat pumpAiStream
 * (reader dibatalkan saat timeout/putus klien), batas ukuran, dan parse JSON.
 * Respons gagal dibatalkan.
 */
async function attemptJson(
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

/**
 * Chat completion non-streaming dengan fallback model & retry tanpa tools.
 * Parity route lama: pesan error `${errorLabel}: <status>`, fallback `|| ''`.
 * Tambahan: tiap percobaan dibatasi timeout (dulu fallback tanpa timeout).
 */
export async function callAiChat(
	apiKey: string,
	url: string,
	messages: AiChatMessage[],
	opts: AiChatOptions,
	fetchImpl: FetchImpl = fetch
): Promise<string> {
	const timeoutMs = opts.timeoutMs ?? OPENROUTER_TIMEOUT_MS;
	const useTools = hasTools(opts.tools);
	const fallbacks = (opts.fallbacks ?? AI_FALLBACK_MODELS).filter((m) => m !== opts.model);
	const clientSignal = opts.clientSignal ?? null;
	// Satu deadline per percobaan (respons awal + body) dan satu anggaran untuk
	// seluruh rantai retry/fallback.
	const callDeadline = Date.now() + (opts.budgetMs ?? Math.max(AI_CALL_BUDGET_MS, timeoutMs));
	const attempt = (model: string, withTools: boolean, title: string) =>
		attemptJson(
			url,
			apiKey,
			title,
			chatPayload(model, messages, opts, withTools, false),
			timeoutMs,
			opts.errorLabel,
			fetchImpl,
			clientSignal,
			Math.min(Date.now() + 2 * timeoutMs, callDeadline)
		);

	let result: { ok: true; data: unknown } | { ok: false; status: number } | null = null;
	let primaryError: unknown = null;
	try {
		result = await attempt(opts.model, useTools, opts.title);

		// Jika gagal saat menyertakan tools, coba ulang tanpa tools.
		if (!result.ok && useTools) {
			result = await attempt(opts.model, false, `${opts.title} (No Tools)`);
		}
	} catch (error) {
		if (clientSignal?.aborted || isBudgetRefusal(error)) throw error;
		primaryError = error;
	}

	// Respons 200 tanpa konten (null/kosong, mis. model kehabisan token) maupun kegagalan
	// timeout/jaringan primary tetap dicoba di fallback.
	const usable = (data: unknown) => {
		const content = extractContent(data);
		return content !== null && content.trim() !== '' ? content : null;
	};
	const primaryContent = result?.ok ? usable(result.data) : null;
	if (primaryContent !== null) return primaryContent;
	let fallbackStatus: number | null = null;
	let lastFallbackError: unknown = null;

	for (const [index, model] of fallbacks.entries()) {
		const isLast = index === fallbacks.length - 1;
		try {
			let fallback = await attempt(model, useTools, `${opts.title} (Fallback ${model})`);
			if (!fallback.ok && useTools) {
				fallback = await attempt(model, false, `${opts.title} (Fallback ${model} No Tools)`);
			}
			if (fallback.ok) {
				const content = usable(fallback.data);
				if (content !== null) return content;
			} else fallbackStatus ??= fallback.status;
		} catch (error) {
			// Klien sudah pergi / salah konfigurasi budget: jangan memanggil model berikutnya.
			if (clientSignal?.aborted || isBudgetRefusal(error)) throw error;
			lastFallbackError = error;
			// Timeout pada fallback terakhir diteruskan apa adanya agar
			// diagnosis benar; selain itu lanjut seperti perilaku lama.
			if (error instanceof AiGatewayError && error.code === 'UPSTREAM_TIMEOUT' && isLast) {
				throw error;
			}
			if (!isLast) continue;
			break;
		}
	}
	const status = result && !result.ok ? result.status : fallbackStatus;
	if (status === null) {
		if (primaryError instanceof AiGatewayError) throw primaryError;
		if (lastFallbackError instanceof AiGatewayError) throw lastFallbackError;
		throw new AiGatewayError(
			'INVALID_RESPONSE',
			`${opts.errorLabel}: respons upstream tidak valid`,
			{
				model: opts.model
			}
		);
	}
	throw new AiGatewayError('UPSTREAM_ERROR', `${opts.errorLabel}: ${status}`, {
		status,
		model: opts.model
	});
}

/**
 * Satu percobaan stream dengan deadline untuk respons awal.
 * Timeout attemptPost hanya membatasi respons awal (headers);
 * aliran body diikat pumpAiStream oleh pemanggil (route).
 */
export async function requestAiStream(
	apiKey: string,
	url: string,
	messages: AiChatMessage[],
	opts: Pick<
		AiChatOptions,
		| 'title'
		| 'maxTokens'
		| 'temperature'
		| 'model'
		| 'tools'
		| 'timeoutMs'
		| 'errorLabel'
		| 'clientSignal'
	>,
	fetchImpl: FetchImpl = fetch
): Promise<Response> {
	const timeoutMs = opts.timeoutMs ?? OPENROUTER_TIMEOUT_MS;
	return attemptPost(
		url,
		apiKey,
		opts.title,
		chatPayload(opts.model, messages, opts, hasTools(opts.tools), true),
		timeoutMs,
		opts.errorLabel,
		fetchImpl,
		opts.clientSignal ?? null
	);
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
	let totalTimer: ReturnType<typeof setTimeout> | null = null;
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

	totalTimer = setTimeout(tripTimeout, totalMs);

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
		if (totalTimer) clearTimeout(totalTimer);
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
 * Stream tangguh: primary -> retry tanpa tools -> tiap fallback (+retry tanpa tools).
 * Mengembalikan respons terakhir bila semua gagal (route memetakan ke 502),
 * atau melempar error terakhir bila tidak ada respons sama sekali.
 */
export async function requestAiStreamResilient(
	apiKey: string,
	url: string,
	messages: AiChatMessage[],
	opts: Pick<
		AiChatOptions,
		| 'title'
		| 'maxTokens'
		| 'temperature'
		| 'model'
		| 'fallbacks'
		| 'tools'
		| 'timeoutMs'
		| 'budgetMs'
		| 'errorLabel'
		| 'clientSignal'
	>,
	fetchImpl: FetchImpl = fetch
): Promise<Response> {
	const useTools = hasTools(opts.tools);
	const baseTimeoutMs = opts.timeoutMs ?? OPENROUTER_TIMEOUT_MS;
	const chainDeadline = Date.now() + (opts.budgetMs ?? Math.max(AI_CALL_BUDGET_MS, baseTimeoutMs));
	const models = [opts.model, ...(opts.fallbacks ?? AI_FALLBACK_MODELS)].filter(
		(model, index, all) => all.indexOf(model) === index
	);
	let lastResponse: Response | null = null;
	let lastError: unknown = null;

	for (const [index, model] of models.entries()) {
		// Klien sudah pergi: jangan memanggil model berikutnya.
		if (opts.clientSignal?.aborted) break;
		const remainingBudget = chainDeadline - Date.now();
		if (remainingBudget <= 0) {
			lastError = new AiGatewayError('UPSTREAM_TIMEOUT', `${opts.errorLabel}: upstream timeout`, {
				model
			});
			break;
		}
		const attemptTimeoutMs = Math.min(baseTimeoutMs, remainingBudget);
		const baseTitle = index === 0 ? opts.title : `${opts.title} (Fallback ${model})`;
		const noToolsTitle =
			index === 0 ? `${opts.title} (No Tools)` : `${opts.title} (Fallback ${model} No Tools)`;
		try {
			let response = await requestAiStream(
				apiKey,
				url,
				messages,
				{
					...opts,
					title: baseTitle,
					model,
					timeoutMs: attemptTimeoutMs,
					clientSignal: opts.clientSignal ?? null
				},
				fetchImpl
			);
			if (!response.ok && useTools && !opts.clientSignal?.aborted) {
				const retryRemaining = chainDeadline - Date.now();
				if (retryRemaining > 0) {
					discardBody(response);
					response = await requestAiStream(
						apiKey,
						url,
						messages,
						{
							...opts,
							title: noToolsTitle,
							model,
							tools: undefined,
							timeoutMs: Math.min(baseTimeoutMs, retryRemaining),
							clientSignal: opts.clientSignal ?? null
						},
						fetchImpl
					);
				}
			}
			// Hanya respons terakhir yang dikembalikan; sisanya dilepas.
			if (lastResponse) discardBody(lastResponse);
			lastResponse = response;
			if (response.ok && response.body) return response;
		} catch (error) {
			if (isBudgetRefusal(error)) {
				if (lastResponse) discardBody(lastResponse);
				throw error;
			}
			lastError = error;
		}
	}

	if (opts.clientSignal?.aborted) {
		if (lastResponse) discardBody(lastResponse);
		throw new AiGatewayError('CLIENT_ABORTED', `${opts.errorLabel}: dibatalkan klien`, {
			model: opts.model
		});
	}

	if (lastResponse) return lastResponse;
	throw lastError instanceof Error
		? lastError
		: new AiGatewayError('UPSTREAM_ERROR', `${opts.errorLabel}: upstream tidak merespons`);
}
