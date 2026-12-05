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

import {
	AI_CALL_BUDGET_MS,
	AI_FALLBACK_MODELS,
	AiGatewayError,
	DEFAULT_AI_MODEL,
	OPENROUTER_API_URL,
	OPENROUTER_TIMEOUT_MS,
	buildChatPayload,
	hasTools,
	isBudgetRefusal,
	isFreeModel,
	publicAiErrorMessage,
	publicAiErrorStatus,
	redactForLog,
	resolveAiModel,
	type AiChatMessage,
	type AiChatOptions,
	type AiTool
} from './aiPolicy';
import {
	AI_STREAM_IDLE_MS,
	AI_STREAM_TOTAL_MS,
	attemptJson,
	attemptPost,
	discardBody,
	pumpAiStream,
	type FetchImpl,
	type JsonAttempt
} from './aiStreamPump';

export {
	AI_FALLBACK_MODELS,
	AI_STREAM_IDLE_MS,
	AI_STREAM_TOTAL_MS,
	AiGatewayError,
	DEFAULT_AI_MODEL,
	OPENROUTER_API_URL,
	isBudgetRefusal,
	isFreeModel,
	publicAiErrorMessage,
	publicAiErrorStatus,
	pumpAiStream,
	redactForLog,
	resolveAiModel
};
export type { AiChatMessage, AiTool };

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
			buildChatPayload(model, messages, opts, withTools, false),
			timeoutMs,
			opts.errorLabel,
			fetchImpl,
			clientSignal,
			Math.min(Date.now() + 2 * timeoutMs, callDeadline)
		);

	let result: JsonAttempt | null = null;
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
		buildChatPayload(opts.model, messages, opts, hasTools(opts.tools), true),
		timeoutMs,
		opts.errorLabel,
		fetchImpl,
		opts.clientSignal ?? null
	);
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
