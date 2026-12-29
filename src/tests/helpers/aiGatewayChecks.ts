import assert from 'node:assert/strict';
import {
	AI_FALLBACK_MODELS,
	AiGatewayError,
	DEFAULT_AI_MODEL,
	callAiChat,
	isFreeModel,
	resolveAiModel,
	publicAiErrorMessage,
	publicAiErrorStatus,
	pumpAiStream,
	requestAiStream,
	requestAiStreamResilient,
	type AiChatMessage
} from '$lib/server/aiGateway';

export const AI_TEST_URL = 'https://openrouter.test/v1/chat/completions';
export const AI_TEST_KEY = 'secret-key-123';
export const AI_TEST_MESSAGES: AiChatMessage[] = [{ role: 'user', content: 'halo' }];
export const AI_TEST_BASE = {
	title: 'T',
	maxTokens: 10,
	temperature: 0,
	model: 'test/model-utama:free',
	fallbacks: ['test/model-cadangan:free'],
	errorLabel: 'AI 1 Error'
};

export const okContent = (content: string) =>
	new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
export const statusResponse = (code: number) => new Response('err', { status: code });
export const hang = (signal?: AbortSignal | null) =>
	new Promise<Response>((_, reject) => {
		if (!signal) return;
		if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'));
		signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
			once: true
		});
	});

export type ScriptedCall = { url: string; init: RequestInit };
export function scripted(
	responses: Array<Response | ((signal?: AbortSignal | null) => Promise<Response>)>
) {
	const calls: ScriptedCall[] = [];
	let index = 0;
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		calls.push({ url, init: init ?? {} });
		const next = responses[Math.min(index++, responses.length - 1)];
		if (typeof next === 'function') return next(init?.signal ?? null);
		return next;
	}) as typeof fetch;
	return { fetchImpl, calls };
}

export const bodyOf = (call: ScriptedCall) => JSON.parse(String(call.init.body));
export const noKeyLeak = (error: unknown) =>
	assert.ok(!String((error as Error)?.message).includes(AI_TEST_KEY));

// / F-034: resource upstream dilepas, bukan hanya respons dibatasi.
export async function runAiGatewayResourceCleanupChecks(): Promise<void> {
	const encoder = new TextEncoder();
	function tracked(chunks: string[], close: boolean) {
		const state = { cancelled: false };
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
				if (close) controller.close();
			},
			cancel() {
				state.cancelled = true;
			}
		});
		return { stream, state };
	}
	const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

	// 21. Headers 200 + body macet: body dibatalkan, bukan sekadar respons 504.
	{
		const body = tracked([], false);
		const { fetchImpl } = scripted([new Response(body.stream, { status: 200 })]);
		const started = Date.now();
		const error = await callAiChat(
			AI_TEST_KEY,
			AI_TEST_URL,
			AI_TEST_MESSAGES,
			{ ...AI_TEST_BASE, timeoutMs: 50 },
			fetchImpl
		).catch((e) => e);
		await settle();
		assert.ok(error instanceof AiGatewayError);
		assert.equal(error.code, 'UPSTREAM_TIMEOUT');
		assert.equal(body.state.cancelled, true);
		assert.ok(Date.now() - started < 5000);
	}

	// 22. Tetesan lambat melewati deadline body: timeout + body dibatalkan.
	{
		const state = { cancelled: false };
		const stream = new ReadableStream<Uint8Array>({
			async start(controller) {
				for (let i = 0; i < 20 && !state.cancelled; i++) {
					try {
						controller.enqueue(encoder.encode(' '));
					} catch {
						return;
					}
					await new Promise((resolve) => setTimeout(resolve, 20));
				}
			},
			cancel() {
				state.cancelled = true;
			}
		});
		const { fetchImpl } = scripted([new Response(stream, { status: 200 })]);
		const error = await callAiChat(
			AI_TEST_KEY,
			AI_TEST_URL,
			AI_TEST_MESSAGES,
			{ ...AI_TEST_BASE, timeoutMs: 100 },
			fetchImpl
		).catch((e) => e);
		await settle();
		assert.equal(error?.code, 'UPSTREAM_TIMEOUT');
		assert.equal(state.cancelled, true);
	}

	// 23. JSON terpotong -> INVALID_RESPONSE tanpa bocor key.
	{
		const body = tracked(['{"choices":[{"message":{"content":"ha'], true);
		const { fetchImpl } = scripted([new Response(body.stream, { status: 200 })]);
		const error = await callAiChat(
			AI_TEST_KEY,
			AI_TEST_URL,
			AI_TEST_MESSAGES,
			AI_TEST_BASE,
			fetchImpl
		).catch((e) => e);
		assert.equal(error?.code, 'INVALID_RESPONSE');
		noKeyLeak(error);
	}

	// 24. Body melampaui batas ukuran -> INVALID_RESPONSE + body dibatalkan.
	{
		const huge = JSON.stringify({ choices: [{ message: { content: 'x'.repeat(1_100_000) } }] });
		const body = tracked([huge.slice(0, 600_000), huge.slice(600_000)], false);
		const { fetchImpl } = scripted([new Response(body.stream, { status: 200 })]);
		const error = await callAiChat(
			AI_TEST_KEY,
			AI_TEST_URL,
			AI_TEST_MESSAGES,
			AI_TEST_BASE,
			fetchImpl
		).catch((e) => e);
		await settle();
		assert.equal(error?.code, 'INVALID_RESPONSE');
		assert.equal(body.state.cancelled, true);
	}

	// 25. Klien putus saat body dibaca: body dibatalkan, tidak lanjut ke fallback.
	{
		const body = tracked([], false);
		const client = new AbortController();
		const { fetchImpl, calls } = scripted([
			new Response(body.stream, { status: 200 }),
			okContent('tidak boleh dipanggil')
		]);
		const pending = callAiChat(
			AI_TEST_KEY,
			AI_TEST_URL,
			AI_TEST_MESSAGES,
			{ ...AI_TEST_BASE, timeoutMs: 5000, clientSignal: client.signal },
			fetchImpl
		).catch((e) => e);
		await settle();
		client.abort();
		const error = await pending;
		await settle();
		assert.ok(error instanceof AiGatewayError);
		assert.equal(body.state.cancelled, true);
		assert.equal(calls.length, 1);
	}

	// 26. Primary gagal lalu klien putus: fallback tidak memanggil upstream.
	{
		const client = new AbortController();
		const { fetchImpl, calls } = scripted([
			async () => {
				client.abort();
				return statusResponse(500);
			},
			okContent('tidak boleh dipanggil')
		]);
		const error = await callAiChat(
			AI_TEST_KEY,
			AI_TEST_URL,
			AI_TEST_MESSAGES,
			{ ...AI_TEST_BASE, clientSignal: client.signal },
			fetchImpl
		).catch((e) => e);
		assert.ok(error instanceof AiGatewayError);
		assert.equal(calls.length, 1);
	}

	// 27. Respons gagal yang dibuang (retry/fallback) dibatalkan; fallback sah tetap jalan.
	{
		const failed = tracked(['rate limited'], false);
		const { fetchImpl } = scripted([new Response(failed.stream, { status: 429 }), okContent('ok')]);
		assert.equal(
			await callAiChat(AI_TEST_KEY, AI_TEST_URL, AI_TEST_MESSAGES, AI_TEST_BASE, fetchImpl),
			'ok'
		);
		await settle();
		assert.equal(failed.state.cancelled, true);
	}

	// 28. Stream tangguh: respons gagal dibuang dibatalkan; klien putus menghentikan rantai.
	{
		const failed = tracked(['err'], false);
		const good = tracked(['data: [DONE]\n\n'], true);
		const { fetchImpl } = scripted([
			new Response(failed.stream, { status: 503 }),
			new Response(good.stream, { status: 200 })
		]);
		const response = await requestAiStreamResilient(
			AI_TEST_KEY,
			AI_TEST_URL,
			AI_TEST_MESSAGES,
			AI_TEST_BASE,
			fetchImpl
		);
		await settle();
		assert.equal(response.status, 200);
		assert.equal(failed.state.cancelled, true);

		const client = new AbortController();
		const chain = scripted([
			async () => {
				client.abort();
				return statusResponse(503);
			},
			new Response('x', { status: 200 })
		]);
		await requestAiStreamResilient(
			AI_TEST_KEY,
			AI_TEST_URL,
			AI_TEST_MESSAGES,
			{ ...AI_TEST_BASE, clientSignal: client.signal },
			chain.fetchImpl
		).catch((e) => e);
		assert.equal(chain.calls.length, 1);
	}

	// 29. Pump: klien sudah putus sebelum mulai, atau onChunk berhenti -> upstream dibatalkan.
	{
		const early = tracked(['data: x\n\n'], false);
		const client = new AbortController();
		client.abort();
		const outcome = await pumpAiStream(early.stream.getReader(), {
			errorLabel: 'AI Stream Error',
			clientSignal: client.signal,
			onChunk: () => {}
		});
		await settle();
		assert.equal(outcome, 'aborted');
		assert.equal(early.state.cancelled, true);

		const rest = tracked(['data: [DONE]\n\n', 'data: sisa\n\n'], false);
		const stopped = await pumpAiStream(rest.stream.getReader(), {
			errorLabel: 'AI Stream Error',
			onChunk: () => true
		});
		await settle();
		assert.equal(stopped, 'done');
		assert.equal(rest.state.cancelled, true);
	}

	// 30. Anggaran rantai non-stream: fallback berhenti saat anggaran habis.
	{
		const { fetchImpl, calls } = scripted([
			statusResponse(500),
			(signal) => hang(signal),
			(signal) => hang(signal)
		]);
		const started = Date.now();
		const error = await callAiChat(
			AI_TEST_KEY,
			AI_TEST_URL,
			AI_TEST_MESSAGES,
			{
				...AI_TEST_BASE,
				fallbacks: ['test/fb-1:free', 'test/fb-2:free'],
				timeoutMs: 50,
				budgetMs: 30
			},
			fetchImpl
		).catch((e) => e);
		assert.equal(error?.code, 'UPSTREAM_TIMEOUT');
		assert.equal(calls.length, 2);
		assert.ok(Date.now() - started < 1000);
	}
}

// Budget AI pemilik Rp 0 — hanya model gratis, ditolak sebelum request keluar.
export async function runAiGatewayBudgetChecks(): Promise<void> {
	// Router gratis memilih model acak (termasuk content-safety): tidak diizinkan.
	assert.equal(isFreeModel('openrouter/free'), false);
	assert.ok(isFreeModel('nvidia/nemotron-3.5-lightning:free'));
	assert.ok(isFreeModel(DEFAULT_AI_MODEL));
	assert.equal(resolveAiModel(undefined), DEFAULT_AI_MODEL);
	// Kandidat berbayar dilewati; kandidat :free berikutnya tetap dipakai.
	assert.equal(
		resolveAiModel('deepseek/deepseek-chat', undefined, 'google/gemma-4-31b-it:free'),
		'google/gemma-4-31b-it:free'
	);
	assert.equal(resolveAiModel('google/gemma-4-31b-it:free'), 'google/gemma-4-31b-it:free');
	for (const configured of ['openrouter/free', 'deepseek/deepseek-chat'])
		assert.equal(resolveAiModel(configured), DEFAULT_AI_MODEL, configured);
	for (const paid of [
		'deepseek/deepseek-chat',
		'openai/gpt-5',
		'x/y:free:extra',
		'free',
		'a/b:freebie'
	])
		assert.equal(isFreeModel(paid), false, paid);
	assert.ok(AI_FALLBACK_MODELS.every(isFreeModel), 'fallback default wajib gratis');

	for (const run of [
		(f: typeof fetch) =>
			callAiChat(
				AI_TEST_KEY,
				AI_TEST_URL,
				AI_TEST_MESSAGES,
				{ ...AI_TEST_BASE, model: 'deepseek/deepseek-chat' },
				f
			),
		(f: typeof fetch) =>
			requestAiStream(
				AI_TEST_KEY,
				AI_TEST_URL,
				AI_TEST_MESSAGES,
				{ ...AI_TEST_BASE, model: 'deepseek/deepseek-chat' },
				f
			)
	]) {
		let fetched = 0;
		const f = (async () => {
			fetched++;
			return okContent('tidak boleh');
		}) as unknown as typeof fetch;
		await assert.rejects(run(f), (error) => {
			assert.ok(error instanceof AiGatewayError);
			assert.equal(error.code, 'PAID_AI_REFUSED');
			assert.equal(publicAiErrorStatus(error), 500);
			assert.doesNotMatch(publicAiErrorMessage(error), /deepseek|berbayar/);
			return true;
		});
		assert.equal(fetched, 0, 'model berbayar tidak pernah dikirim ke provider');
	}

	// Tool berbayar, konten '', dan penolakan budget yang tak boleh tertelan.
	let fetched = 0;
	const counting = (async () => {
		fetched++;
		return okContent('x');
	}) as unknown as typeof fetch;
	const paidTool = [{ type: 'openrouter:web_search' }];
	for (const run of [
		() =>
			callAiChat(
				AI_TEST_KEY,
				AI_TEST_URL,
				AI_TEST_MESSAGES,
				{ ...AI_TEST_BASE, tools: paidTool },
				counting
			),
		() =>
			requestAiStreamResilient(
				AI_TEST_KEY,
				AI_TEST_URL,
				AI_TEST_MESSAGES,
				{ ...AI_TEST_BASE, tools: paidTool },
				counting
			),
		() =>
			requestAiStreamResilient(
				AI_TEST_KEY,
				AI_TEST_URL,
				AI_TEST_MESSAGES,
				{ ...AI_TEST_BASE, model: 'deepseek/deepseek-chat' },
				counting
			)
	])
		await assert.rejects(run(), (error) => (error as AiGatewayError).code === 'PAID_AI_REFUSED');
	assert.equal(fetched, 0, 'tak ada request berbayar maupun fallback diam-diam');

	// Konten '' (bukan null) juga memicu fallback.
	const empty = scripted([okContent(''), okContent('isi')]);
	assert.equal(
		await callAiChat(AI_TEST_KEY, AI_TEST_URL, AI_TEST_MESSAGES, AI_TEST_BASE, empty.fetchImpl),
		'isi'
	);
	assert.equal(empty.calls.length, 2);

	// Primary kosong + fallback 429 -> UPSTREAM_ERROR 429 (kuota gratis), bukan "tidak valid".
	const quota = scripted([okContent(''), statusResponse(429)]);
	const error = await callAiChat(
		AI_TEST_KEY,
		AI_TEST_URL,
		AI_TEST_MESSAGES,
		AI_TEST_BASE,
		quota.fetchImpl
	).catch((e) => e);
	assert.equal(error?.code, 'UPSTREAM_ERROR');
	assert.equal(error?.status, 429);

	// Primary timeout atau network error -> fallback tetap dicoba.
	const afterTimeout = scripted([(signal) => hang(signal), okContent('cadangan-timeout')]);
	assert.equal(
		await callAiChat(
			AI_TEST_KEY,
			AI_TEST_URL,
			AI_TEST_MESSAGES,
			{ ...AI_TEST_BASE, timeoutMs: 40 },
			afterTimeout.fetchImpl
		),
		'cadangan-timeout'
	);
	assert.equal(afterTimeout.calls.length, 2);

	const afterNetwork = scripted([
		async () => {
			throw new Error('network reset');
		},
		okContent('cadangan-network')
	]);
	assert.equal(
		await callAiChat(
			AI_TEST_KEY,
			AI_TEST_URL,
			AI_TEST_MESSAGES,
			AI_TEST_BASE,
			afterNetwork.fetchImpl
		),
		'cadangan-network'
	);
	assert.equal(afterNetwork.calls.length, 2);

	// Stream resilient dengan client abort setelah status non-2xx harus melempar CLIENT_ABORTED.
	const abortCtrl = new AbortController();
	const streamAbort = scripted([
		async () => {
			abortCtrl.abort();
			return statusResponse(503);
		},
		new Response('should-not-run', { status: 200 })
	]);
	const abortErr = await requestAiStreamResilient(
		AI_TEST_KEY,
		AI_TEST_URL,
		AI_TEST_MESSAGES,
		{ ...AI_TEST_BASE, clientSignal: abortCtrl.signal },
		streamAbort.fetchImpl
	).catch((e) => e);
	assert.ok(abortErr instanceof AiGatewayError);
	assert.equal(abortErr.code, 'CLIENT_ABORTED');
	assert.equal(streamAbort.calls.length, 1);
}
