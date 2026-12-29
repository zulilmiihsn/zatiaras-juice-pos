import assert from 'node:assert/strict';
import {
	AiGatewayError,
	callAiChat,
	publicAiErrorMessage,
	publicAiErrorStatus,
	pumpAiStream,
	redactForLog,
	requestAiStream,
	requestAiStreamResilient
} from '$lib/server/aiGateway';
import {
	AI_TEST_BASE as BASE,
	AI_TEST_KEY as KEY,
	AI_TEST_MESSAGES as MESSAGES,
	AI_TEST_URL as URL,
	bodyOf,
	hang,
	noKeyLeak,
	okContent,
	runAiGatewayBudgetChecks,
	runAiGatewayResourceCleanupChecks,
	scripted,
	statusResponse as status
} from './helpers/aiGatewayChecks';

// 1. Primary sukses: satu panggilan, model + auth benar.
{
	const { fetchImpl, calls } = scripted([okContent('hai')]);
	const out = await callAiChat(KEY, URL, MESSAGES, BASE, fetchImpl);
	assert.equal(out, 'hai');
	assert.equal(calls.length, 1);
	assert.equal(bodyOf(calls[0]).model, 'test/model-utama:free');
	assert.equal((calls[0].init.headers as Record<string, string>).Authorization, `Bearer ${KEY}`);
}

// 2. Primary 429 -> fallback dipakai.
{
	const { fetchImpl, calls } = scripted([status(429), okContent('cadangan')]);
	const out = await callAiChat(KEY, URL, MESSAGES, BASE, fetchImpl);
	assert.equal(out, 'cadangan');
	assert.equal(calls.length, 2);
	assert.equal(bodyOf(calls[1]).model, 'test/model-cadangan:free');
	assert.match(String((calls[1].init.headers as Record<string, string>)['X-Title']), /Fallback/);
}

// 3. Semua gagal -> UPSTREAM_ERROR + status, tanpa bocor key.
{
	const { fetchImpl, calls } = scripted([status(500), status(503)]);
	const error = await callAiChat(KEY, URL, MESSAGES, BASE, fetchImpl).catch((e) => e);
	assert.ok(error instanceof AiGatewayError);
	assert.equal(error.code, 'UPSTREAM_ERROR');
	assert.equal(error.status, 500);
	assert.equal(error.message, 'AI 1 Error: 500');
	noKeyLeak(error);
	assert.equal(calls.length, 2);
}

// 4. Primary gantung -> timeout + abort signal.
{
	let seenSignal: AbortSignal | null = null;
	const fetchImpl = (async (_url: string, init?: RequestInit) => {
		seenSignal = (init?.signal as AbortSignal | null) ?? null;
		return hang(seenSignal);
	}) as typeof fetch;
	const started = Date.now();
	const error = await callAiChat(KEY, URL, MESSAGES, { ...BASE, timeoutMs: 50 }, fetchImpl).catch(
		(e) => e
	);
	assert.ok(error instanceof AiGatewayError);
	assert.equal(error.code, 'UPSTREAM_TIMEOUT');
	assert.equal(error.message, 'AI 1 Error: upstream timeout');
	noKeyLeak(error);
	assert.ok(Date.now() - started < 5000);
	assert.equal((seenSignal as AbortSignal | null)?.aborted, true);
}

// 5. Fallback gantung -> timeout juga (dulu tanpa deadline).
{
	const { fetchImpl } = scripted([status(500), (signal) => hang(signal)]);
	const error = await callAiChat(KEY, URL, MESSAGES, { ...BASE, timeoutMs: 50 }, fetchImpl).catch(
		(e) => e
	);
	assert.ok(error instanceof AiGatewayError);
	assert.equal(error.code, 'UPSTREAM_TIMEOUT');
}

// 6. Body malformed -> INVALID_RESPONSE.
{
	const { fetchImpl } = scripted([new Response(JSON.stringify({}), { status: 200 })]);
	const error = await callAiChat(KEY, URL, MESSAGES, BASE, fetchImpl).catch((e) => e);
	assert.ok(error instanceof AiGatewayError);
	assert.equal(error.code, 'INVALID_RESPONSE');
	noKeyLeak(error);
}

// 7. Gagal dengan tools -> ulang tanpa tools.
{
	const tools = [{ type: 'function', function: { name: 'cari' } }];
	const { fetchImpl, calls } = scripted([status(400), okContent('tanpa-tools')]);
	const out = await callAiChat(KEY, URL, MESSAGES, { ...BASE, tools }, fetchImpl);
	assert.equal(out, 'tanpa-tools');
	assert.equal(calls.length, 2);
	assert.ok('tools' in bodyOf(calls[0]));
	assert.ok(!('tools' in bodyOf(calls[1])));
}

// 8. Primary 500 + fallback tanpa konten -> UPSTREAM_ERROR 500 (dulu '' = gelembung
// jawaban kosong; status primary tetap dilaporkan secara deterministik).
{
	const { fetchImpl } = scripted([
		status(500),
		new Response(JSON.stringify({ choices: [{ message: {} }] }), { status: 200 })
	]);
	const error = await callAiChat(KEY, URL, MESSAGES, BASE, fetchImpl).catch((e) => e);
	assert.equal(error?.code, 'UPSTREAM_ERROR');
	assert.equal(error?.status, 500);
}

// 8b. primary 200 tanpa konten (model kehabisan token) -> fallback dipakai.
{
	const { fetchImpl, calls } = scripted([
		new Response(
			JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: null } }] }),
			{ status: 200 }
		),
		okContent('dari cadangan')
	]);
	assert.equal(await callAiChat(KEY, URL, MESSAGES, BASE, fetchImpl), 'dari cadangan');
	assert.equal(calls.length, 2);
	assert.equal(bodyOf(calls[1]).model, 'test/model-cadangan:free');
	// Reasoning dimatikan agar max_tokens dipakai untuk jawaban.
	assert.deepEqual(bodyOf(calls[0]).reasoning, { enabled: false });
}

// 9. Stream tangguh: primary+no-tools gagal -> fallback sukses.
{
	const withTools = [{ type: 'function', function: { name: 'cari' } }];
	const good = new Response('stream', { status: 200 });
	const { fetchImpl, calls } = scripted([status(500), status(500), good]);
	const res = await requestAiStreamResilient(
		KEY,
		URL,
		MESSAGES,
		{ ...BASE, tools: withTools },
		fetchImpl
	);
	assert.equal(res.ok, true);
	assert.equal(calls.length, 3);
	const titles = calls.map((c) => String((c.init.headers as Record<string, string>)['X-Title']));
	assert.deepEqual(titles, ['T', 'T (No Tools)', 'T (Fallback test/model-cadangan:free)']);
}

// 10. Stream semua gagal -> respons terakhir (route memetakan 502).
{
	const { fetchImpl } = scripted([status(502), status(500)]);
	const res = await requestAiStreamResilient(KEY, URL, MESSAGES, BASE, fetchImpl);
	assert.equal(res.ok, false);
	assert.equal(res.status, 500);
}

// 11. Stream semua melempar -> error terakhir dilempar.
{
	const boom = new Error('jaringan putus');
	const fetchImpl = (async () => {
		throw boom;
	}) as typeof fetch;
	const error = await requestAiStreamResilient(
		KEY,
		URL,
		MESSAGES,
		{ ...BASE, fallbacks: [] },
		fetchImpl
	).catch((e) => e);
	assert.equal(error, boom);
}

// 12. Stream tunggal punya deadline respons awal.
{
	const fetchImpl = (async (_url: string, init?: RequestInit) => {
		return hang(init?.signal ?? null);
	}) as typeof fetch;
	const error = await requestAiStream(
		KEY,
		URL,
		MESSAGES,
		{ ...BASE, timeoutMs: 50 },
		fetchImpl
	).catch((e) => e);
	assert.ok(error instanceof AiGatewayError);
	assert.equal(error.code, 'UPSTREAM_TIMEOUT');
}

// 13. headers cepat tapi body macet -> UPSTREAM_TIMEOUT, tanpa bocor key.
{
	const stalled = new Response(new ReadableStream(), { status: 200 });
	const { fetchImpl } = scripted([stalled]);
	const started = Date.now();
	const error = await callAiChat(KEY, URL, MESSAGES, { ...BASE, timeoutMs: 50 }, fetchImpl).catch(
		(e) => e
	);
	assert.ok(error instanceof AiGatewayError);
	assert.equal(error.code, 'UPSTREAM_TIMEOUT');
	noKeyLeak(error);
	assert.ok(Date.now() - started < 5000);
}

// 14. stream tanpa chunk melewati idle -> TIMEOUT + reader dibatalkan.
{
	let cancelled = false;
	const idle = new ReadableStream({
		cancel() {
			cancelled = true;
		}
	});
	const reader = idle.getReader();
	const started = Date.now();
	const error = await pumpAiStream(reader, {
		totalMs: 5000,
		idleMs: 50,
		errorLabel: 'AI Stream Error',
		onChunk: () => {}
	}).catch((e) => e);
	assert.ok(error instanceof AiGatewayError);
	assert.equal(error.code, 'UPSTREAM_TIMEOUT');
	assert.equal(cancelled, true);
	assert.ok(Date.now() - started < 5000);
}

// 15. tetesan lambat melewati total -> TIMEOUT walau chunk datang.
{
	const trickle = new ReadableStream({
		async start(controller) {
			controller.enqueue(new TextEncoder().encode('data: {"a":1}\n\n'));
			await new Promise((resolve) => setTimeout(resolve, 200));
			controller.enqueue(new TextEncoder().encode('data: {"a":2}\n\n'));
		}
	});
	const seen: string[] = [];
	const error = await pumpAiStream(trickle.getReader(), {
		totalMs: 50,
		idleMs: 5000,
		errorLabel: 'AI Stream Error',
		onChunk: (value) => {
			seen.push(new TextDecoder().decode(value));
		}
	}).catch((e) => e);
	assert.ok(error instanceof AiGatewayError);
	assert.equal(error.code, 'UPSTREAM_TIMEOUT');
	assert.equal(seen.length, 1);
}

// 16. putus klien -> 'aborted' diam-diam + upstream dibatalkan.
{
	let cancelled = false;
	const infinite = new ReadableStream({
		cancel() {
			cancelled = true;
		}
	});
	const client = new AbortController();
	const outcome = pumpAiStream(infinite.getReader(), {
		totalMs: 5000,
		idleMs: 5000,
		errorLabel: 'AI Stream Error',
		clientSignal: client.signal,
		onChunk: () => {}
	});
	client.abort();
	assert.equal(await outcome, 'aborted');
	assert.equal(cancelled, true);
}

// 17. onChunk minta berhenti -> 'done', lock dilepas.
{
	const two = new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
			controller.enqueue(new TextEncoder().encode('data: {"a":2}\n\n'));
			controller.close();
		}
	});
	const chunks: string[] = [];
	const outcome = await pumpAiStream(two.getReader(), {
		totalMs: 5000,
		idleMs: 5000,
		errorLabel: 'AI Stream Error',
		onChunk: (value) => {
			const text = new TextDecoder().decode(value);
			chunks.push(text);
			return text.includes('[DONE]');
		}
	});
	assert.equal(outcome, 'done');
	assert.equal(chunks.length, 1);
}

// 18. attempt dibatalkan klien sejak awal -> TIMEOUT tanpa fetch gantung.
{
	const client = new AbortController();
	client.abort();
	const fetchImpl = (async (_url: string, init?: RequestInit) => {
		if ((init?.signal as AbortSignal | null)?.aborted) {
			throw new DOMException('Aborted', 'AbortError');
		}
		return hang(init?.signal ?? null);
	}) as typeof fetch;
	const error = await requestAiStream(
		KEY,
		URL,
		MESSAGES,
		{ ...BASE, timeoutMs: 5000, clientSignal: client.signal },
		fetchImpl
	).catch((e) => e);
	assert.ok(error instanceof AiGatewayError);
	// Putus klien dibedakan dari timeout provider.
	assert.equal(error.code, 'CLIENT_ABORTED');
	assert.equal(publicAiErrorStatus(error), 499);
	noKeyLeak(error);
}

// 19. pesan publik tetap per kelas; teks mentah tak bocor.
{
	assert.equal(
		publicAiErrorMessage(new AiGatewayError('UPSTREAM_TIMEOUT', 'x')),
		'Asisten AI kehabisan waktu. Silakan coba lagi.'
	);
	assert.equal(publicAiErrorStatus(new AiGatewayError('UPSTREAM_TIMEOUT', 'x')), 504);
	assert.equal(
		publicAiErrorMessage(new AiGatewayError('INVALID_RESPONSE', 'x')),
		'Respons AI tidak valid. Silakan coba lagi.'
	);
	assert.equal(publicAiErrorStatus(new AiGatewayError('INVALID_RESPONSE', 'x')), 502);
	assert.equal(
		publicAiErrorMessage(new AiGatewayError('UPSTREAM_ERROR', 'x', { status: 500 })),
		'Asisten AI sementara tidak dapat merespons. Silakan coba lagi.'
	);
	assert.equal(publicAiErrorStatus(new AiGatewayError('UPSTREAM_ERROR', 'x')), 502);
	assert.equal(
		publicAiErrorMessage(new Error('boom')),
		'Terjadi kesalahan saat memproses pertanyaan. Silakan coba lagi.'
	);
	assert.equal(publicAiErrorStatus(new Error('boom')), 500);
}

// 20. injeksi SQL/skema/endpoint/kredensial tak muncul di publik/log.
{
	const injected = [
		"error near SELECT * FROM profil WHERE password='x'",
		'D1_ERROR: no such table: buku_kas',
		'fetch failed: https://openrouter.ai/api/v1/chat/completions 500',
		'key sk-or-v1-abc123XYZ qwerty',
		'Authorization: Bearer sk-live-999',
		'OPENROUTER_API_KEY=sk-secret-1',
		'password=kasir123 bocor'
	];
	for (const payload of injected) {
		const error = new Error(payload);
		const publicMessage = publicAiErrorMessage(error);
		assert.ok(!publicMessage.includes(payload.slice(0, 20)), payload);
		assert.ok(!/SELECT|sk-|Bearer|password|OPENROUTER/i.test(publicMessage), payload);
		const logged = redactForLog(error);
		assert.ok(!logged.includes('sk-or-v1-abc123XYZ'), payload);
		assert.ok(!logged.includes('sk-live-999'), payload);
		assert.ok(!logged.includes('sk-secret-1'), payload);
		assert.ok(!logged.includes('kasir123'), payload);
		assert.ok(!logged.includes('Bearer sk-live-999'), payload);
	}
	// Batas panjang log.
	assert.ok(redactForLog(new Error('x'.repeat(2000))).length <= 500);
	// Non-error ikut teredaksi.
	assert.ok(!redactForLog('token sk-abcdef12345 끝').includes('sk-abcdef12345'));
}

// / F-034: resource upstream dilepas, bukan hanya respons dibatasi.
await runAiGatewayResourceCleanupChecks();

// Budget AI pemilik Rp 0 — hanya model gratis, ditolak sebelum request keluar.
await runAiGatewayBudgetChecks();

console.log('ai-gateway-tests: all assertions passed');
process.exit(0);
