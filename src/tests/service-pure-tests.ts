import assert from 'node:assert/strict';
import { parsePrinterConfig } from '../lib/utils/printerConfig.js';
import { nextPendingSyncAt, selectSyncablePendings } from '../lib/utils/offlineQueue.js';
import type { PendingTransaction } from '../lib/utils/offlineQueue.js';
import test from 'node:test';
import { bestEffortCache } from '../lib/utils/cachePersistence';
import { getSession, isSessionPayload, logoutSession } from '../lib/services/sessionService';
import { MonitoringHttpError, fetchMonitoringSummary } from '../lib/services/monitoringService';
import { actOnWebOrder, fetchWebOrders } from '../lib/services/webOrderService';
import { clearCsrfTokenCache } from '../lib/utils/csrf';

// parsePrinterConfig: murni, tak sentuh localStorage.
assert.deepEqual(parsePrinterConfig(null), {
	method: 'intent',
	paperSize: '58mm',
	printMode: 'image',
	deviceName: ''
});
assert.deepEqual(parsePrinterConfig('rusak'), {
	method: 'intent',
	paperSize: '58mm',
	printMode: 'image',
	deviceName: ''
});
assert.deepEqual(
	parsePrinterConfig({ method: 'server', paperSize: '80mm', printMode: 'text', deviceName: 'PC' }),
	{
		method: 'server',
		paperSize: '80mm',
		printMode: 'text',
		deviceName: 'PC'
	}
);
assert.deepEqual(
	parsePrinterConfig({ method: 'fax', paperSize: 'A4', deviceName: 42 }).method,
	'intent'
);
assert.deepEqual(parsePrinterConfig({ method: 'usb' }).paperSize, '58mm');

const now = Date.now();
const base: PendingTransaction = {
	schema_version: 2,
	queue_id: 'q',
	branch: 'samarinda',
	status: 'pending',
	created_at: new Date(now).toISOString(),
	updated_at: new Date(now).toISOString(),
	attempt_count: 0,
	next_attempt_at: 0,
	last_error: null,
	failure_kind: null
};
const item = (patch: Partial<PendingTransaction>): PendingTransaction => ({ ...base, ...patch });

// Tahan permanen: review owner, cabang beda, auth/konflik.
const mixed = [
	item({ queue_id: 'ok' }),
	item({ queue_id: 'review', requires_owner_review: true }),
	item({ queue_id: 'cabang', branch: 'balikpapan' }),
	item({ queue_id: 'auth', failure_kind: 'auth', next_attempt_at: Number.MAX_SAFE_INTEGER }),
	item({ queue_id: 'konflik', failure_kind: 'conflict', next_attempt_at: Number.MAX_SAFE_INTEGER }),
	item({ queue_id: 'nanti', next_attempt_at: now + 3600_000 })
];
assert.deepEqual(
	selectSyncablePendings(mixed, { activeBranch: 'samarinda' }).map((i) => i.queue_id),
	['ok']
);
assert.equal(nextPendingSyncAt(mixed.slice(1), 'samarinda'), now + 3600_000);
assert.equal(nextPendingSyncAt(mixed.slice(1, 5), 'samarinda'), null);
assert.equal(nextPendingSyncAt([item({ status: 'syncing' })], 'samarinda'), now + 300_000);
// Force tetap hormati review/cabang/permanen.
assert.deepEqual(
	selectSyncablePendings(mixed, { activeBranch: 'samarinda', force: true }).map((i) => i.queue_id),
	['ok', 'nanti']
);
// queueIds eksplisit lolos antrean waktu, bukan permanen.
assert.deepEqual(
	selectSyncablePendings(mixed, {
		activeBranch: 'samarinda',
		queueIds: new Set(['nanti', 'auth'])
	}).map((i) => i.queue_id),
	['ok', 'auth', 'nanti']
);

console.log('service-pure-tests: all assertions passed');

await test('an optional cache deadline cannot block its authoritative caller or leak late rejections', async (context) => {
	context.mock.timers.enable({ apis: ['setTimeout'] });
	let rejectLate!: (error: Error) => void;
	const storage = new Promise<unknown>((_resolve, reject) => {
		rejectLate = reject;
	});
	const pending = bestEffortCache(() => storage, 20);
	context.mock.timers.tick(20);
	assert.equal(await pending, undefined);
	rejectLate(new Error('Late cache failure'));
	await Promise.resolve();
});

await test('sessionService validates session payloads and handles non-OK responses', async () => {
	assert.equal(isSessionPayload(null), false);
	assert.equal(isSessionPayload({ authenticated: false }), true);
	assert.equal(isSessionPayload({ authenticated: true, user: null, expiresAt: 1000 }), false);
	assert.equal(
		isSessionPayload({
			authenticated: true,
			user: { role: 'pemilik', branch: 'samarinda' },
			expiresAt: 123456
		}),
		true
	);

	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async (input, init) => {
			if (input === '/api/session') {
				assert.equal(init?.credentials, 'include');
				return Response.json({
					authenticated: true,
					user: { role: 'kasir', branch: 'samarinda' },
					expiresAt: Date.now() + 60_000
				});
			}
			if (input === '/api/logout') {
				assert.equal(init?.method, 'POST');
				assert.equal(init?.credentials, 'include');
				return Response.json({ success: true });
			}
			return new Response(null, { status: 404 });
		};

		const session = await getSession({ cache: 'no-store' });
		assert.equal(session?.authenticated, true);
		assert.equal(session?.user?.role, 'kasir');
		assert.equal(await logoutSession(), true);

		globalThis.fetch = async () => new Response('unauthorized', { status: 401 });
		assert.equal(await getSession(), null);
		assert.equal(await logoutSession(), false);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

await test('monitoringService returns summary on 200 and throws MonitoringHttpError on HTTP failure', async () => {
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async (input, init) => {
			assert.equal(input, '/api/monitoring?windowMinutes=60');
			assert.equal(init?.credentials, 'include');
			return Response.json({ degraded: false, errors: { total: 0 } });
		};
		const ok = await fetchMonitoringSummary(60);
		assert.equal(ok.degraded, false);

		globalThis.fetch = async () => new Response('fail', { status: 503 });
		await assert.rejects(async () => fetchMonitoringSummary(60), MonitoringHttpError);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

await test('webOrderService loads web orders and submits accept/reject actions with error handling', async () => {
	const originalFetch = globalThis.fetch;
	clearCsrfTokenCache();
	try {
		globalThis.fetch = async (input, init) => {
			if (input === '/api/antrean/web') {
				assert.equal(init?.cache, 'no-store');
				return Response.json({
					data: {
						enabled: true,
						unavailable: false,
						orders: [
							{
								id: 'web-1',
								name: 'Siti',
								pickupNote: null,
								note: null,
								total: 15000,
								uniqueCode: 123,
								payTotal: 15123,
								items: [],
								createdAt: 1000
							}
						]
					}
				});
			}
			if (input === '/api/csrf') {
				return Response.json({ token: 'csrf-web-1' });
			}
			if (input === '/api/antrean/web/web-1/terima') {
				assert.equal(init?.method, 'POST');
				return Response.json({ ok: true });
			}
			if (input === '/api/antrean/web/web-2/tolak') {
				return Response.json({ message: 'Harga berubah' }, { status: 409 });
			}
			return new Response(null, { status: 404 });
		};

		const loaded = await fetchWebOrders();
		assert.equal(loaded?.enabled, true);
		assert.equal(loaded?.orders.length, 1);
		assert.deepEqual(await actOnWebOrder('web-1', 'terima'), { ok: true });
		assert.deepEqual(await actOnWebOrder('web-2', 'tolak'), {
			ok: false,
			message: 'Harga berubah'
		});

		globalThis.fetch = async () => new Response('bad gateway', { status: 502 });
		assert.equal(await fetchWebOrders(), null);
	} finally {
		clearCsrfTokenCache();
		globalThis.fetch = originalFetch;
	}
});
