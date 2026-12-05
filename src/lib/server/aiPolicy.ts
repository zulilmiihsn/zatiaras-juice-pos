/**
 * Kebijakan AI server: penegakan budget Rp 0 (model `:free` spesifik & tolak tool berbayar),
 * typed error `AiGatewayError`, pemetaan pesan/status publik, dan redaksi log kredensial.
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

export type AiGatewayErrorCode =
	| 'UPSTREAM_TIMEOUT'
	| 'UPSTREAM_ERROR'
	| 'INVALID_RESPONSE'
	/** Klien memutus permintaan; bukan kegagalan provider. */
	| 'CLIENT_ABORTED'
	/** Budget pemilik Rp 0; model/tool berbayar ditolak sebelum request. */
	| 'PAID_AI_REFUSED';

export interface AiChatOptions {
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

export const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/chat/completions';
export const OPENROUTER_TIMEOUT_MS = 25_000;
// Anggaran total satu panggilan non-stream lintas retry/fallback.
export const AI_CALL_BUDGET_MS = 60_000;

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

export function clientAborted(errorLabel: string): AiGatewayError {
	return new AiGatewayError('CLIENT_ABORTED', `${errorLabel}: klien membatalkan permintaan`);
}

export function hasTools(tools?: AiTool[]): boolean {
	return !!tools && tools.length > 0;
}

export function buildOpenRouterHeaders(apiKey: string, title: string): Record<string, string> {
	return {
		Authorization: `Bearer ${apiKey}`,
		'Content-Type': 'application/json',
		'HTTP-Referer': 'https://zatiaraspos.com',
		'X-Title': title
	};
}

export function buildChatPayload(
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
