import assert from 'node:assert/strict';
import type { D1Database } from '@cloudflare/workers-types';
import { computeItemFinancials } from '$lib/server/checkout/financials';
import { currentCatalogTotal } from '$lib/server/checkout/itemInputs';
import type { AddOnRow, ProductRow } from '$lib/server/checkout/types';
import { RealtimeDurableObject } from '$lib/server/realtimeDurableObject.js';
import { RealtimeDurableObject as CashierRealtimeHub } from '$lib/server/kiosk/cashierRealtimeHub';
import { consumeRateLimit } from '$lib/server/rateLimit';
import { connectRealtimeForBranch } from '$lib/server/realtimeRequestHandler';
import { branchContext } from '$lib/server/branchResolver';

// DO rate-limit: fail closed on limit <= 0, no KV expirationTtl option, alarm prunes expired keys.
export async function runRealtimeRateLimitChecks(statementDb: D1Database): Promise<void> {
	const store = new Map<string, unknown>();
	const putOptions: unknown[] = [];
	let alarmAt: number | null = null;
	let projectionFailure: Error | undefined;
	let cleanupFailure: Error | undefined;
	const sockets: Array<{
		sent: string[];
		closed: Array<{ code?: number; reason?: string }>;
		attachment: unknown;
		send(payload: string): void;
		close(code?: number, reason?: string): void;
		serializeAttachment(value: unknown): void;
		deserializeAttachment(): unknown;
	}> = [];
	interface MockDoStorage {
		get(key: string): Promise<unknown>;
		put(key: string, value: unknown, opts?: unknown): Promise<void>;
		delete(key: string | string[]): Promise<boolean | number>;
		list(opts?: { prefix?: string }): Promise<Map<string, unknown>>;
		getAlarm(): Promise<number | null>;
		setAlarm(time: number): Promise<void>;
		transaction<T>(fn: (tx: MockDoStorage) => Promise<T>): Promise<T>;
	}
	const storage: MockDoStorage = {
		async get(key: string) {
			if (key === 'shift:active' && projectionFailure) throw projectionFailure;
			return store.get(key);
		},
		async put(key: string, value: unknown, opts?: unknown) {
			putOptions.push(opts);
			store.set(key, value);
		},
		async delete(key: string | string[]) {
			if (Array.isArray(key)) {
				let count = 0;
				for (const item of key) {
					if (store.delete(item)) count++;
				}
				return count;
			}
			return store.delete(key);
		},
		async list(opts?: { prefix?: string }) {
			if (cleanupFailure) throw cleanupFailure;
			const out = new Map<string, unknown>();
			for (const [k, v] of store.entries()) {
				if (!opts?.prefix || k.startsWith(opts.prefix)) out.set(k, v);
			}
			return out;
		},
		async getAlarm() {
			return alarmAt;
		},
		async setAlarm(time: number) {
			alarmAt = time;
		},
		async transaction<T>(fn: (tx: MockDoStorage) => Promise<T>) {
			return fn(storage);
		}
	};
	const hub = new RealtimeDurableObject(
		{
			acceptWebSocket(socket: (typeof sockets)[number]) {
				sockets.push(socket);
			},
			getWebSockets() {
				return sockets;
			},
			storage
		} as never,
		{}
	);

	// Invalid limit <= 0 must be rejected at DO and fail closed in consumeRateLimit.
	const badLimitRes = await hub.fetch(
		new Request('https://rate-limit.local/rate-limit', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ identifier: 'bad', limit: 0, windowMs: 60_000 })
		})
	);
	assert.equal(badLimitRes.status, 400);

	const invalidConsume = await consumeRateLimit(statementDb, 'samarinda', 'bad-limit', 0, 60_000, {
		env: {
			REALTIME_HUB: {
				idFromName: () => 'sam',
				get: () => ({ fetch: (req: Request) => hub.fetch(req) })
			}
		}
	} as unknown as App.Platform);
	assert.equal(invalidConsume.allowed, false);
	assert.equal(invalidConsume.available, false);

	// Valid DO rate-limit write must not pass KV expirationTtl and must schedule alarm cleanup.
	const okRes = await hub.fetch(
		new Request('https://rate-limit.local/rate-limit', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ identifier: 'user-1', limit: 2, windowMs: 1_000 })
		})
	);
	assert.equal(okRes.status, 200);
	assert.equal(
		putOptions.every((opt) => opt === undefined),
		true
	);
	assert.equal(typeof alarmAt, 'number');

	// Expired rate keys are pruned by alarm().
	store.set('rate:stale', { count: 1, resetAt: Date.now() - 10_000 });
	await (hub as unknown as { alarm(): Promise<void> }).alarm();
	assert.equal(store.has('rate:stale'), false);
	assert.equal(store.has('rate:user-1'), true);

	const backendHub = new CashierRealtimeHub({ storage } as never, {
		BRANCH_ACCOUNT_MODE: 'backend',
		BRANCH_ACCOUNT_IDENTITY: 'samarinda'
	});
	const projectionAt = Date.now() + 5000;
	alarmAt = projectionAt;
	store.set('rate:stale', { count: 1, resetAt: projectionAt - 10_000 });
	store.set('rate:user-1', { count: 1, resetAt: projectionAt + 60_000 });
	store.set('shift:active', null);
	store.set('projection:tail', 1);
	await backendHub.alarm();
	assert.equal(store.has('rate:stale'), false, 'backend alarm prunes expired rate keys');
	assert.equal(store.has('rate:user-1'), true);
	assert.equal(alarmAt, projectionAt, 'rate cleanup preserves a pending projection retry');
	projectionFailure = new Error('projection storage unavailable');
	cleanupFailure = new Error('rate storage unavailable');
	await assert.rejects(
		() => backendHub.alarm(),
		(error) => error === projectionFailure
	);
	projectionFailure = undefined;
	await assert.rejects(
		() => backendHub.alarm(),
		(error) => error === cleanupFailure
	);
	cleanupFailure = undefined;

	// Disconnect-session closes matching socket only; publish closes expired session sockets.
	const mkSocket = (attachment: unknown) => ({
		sent: [] as string[],
		closed: [] as Array<{ code?: number; reason?: string }>,
		attachment,
		send(payload: string) {
			this.sent.push(payload);
		},
		close(code?: number, reason?: string) {
			this.closed.push({ code, reason });
		},
		serializeAttachment(value: unknown) {
			this.attachment = value;
		},
		deserializeAttachment() {
			return this.attachment;
		}
	});
	const activeSock = mkSocket({
		connectedAt: new Date().toISOString(),
		sessionId: 'samarinda.keep',
		expiresAt: Date.now() + 60_000
	});
	const revokedSock = mkSocket({
		connectedAt: new Date().toISOString(),
		sessionId: 'samarinda.revoke',
		expiresAt: Date.now() + 60_000
	});
	const expiredSock = mkSocket({
		connectedAt: new Date().toISOString(),
		sessionId: 'samarinda.expired',
		expiresAt: Date.now() - 1_000
	});
	sockets.push(activeSock, revokedSock, expiredSock);

	const discRes = await hub.fetch(
		new Request('https://realtime.local/disconnect-session', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ sessionId: 'samarinda.revoke' })
		})
	);
	assert.equal(discRes.status, 200);
	assert.equal(revokedSock.closed.length, 1);
	assert.equal(activeSock.closed.length, 0);

	const pubRes = await hub.fetch(
		new Request('https://realtime.local/publish', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ table: 'buku_kas', action: 'insert' })
		})
	);
	assert.equal(pubRes.status, 200);
	assert.equal(activeSock.sent.length, 1);
	assert.equal(expiredSock.sent.length, 0);
	assert.equal(expiredSock.closed.length, 1);

	// connectRealtimeForBranch must reject foreign Origin header.
	const badOriginRes = await connectRealtimeForBranch(
		new Request('https://pos.zatiaras.test/api/realtime?branch=samarinda', {
			headers: { origin: 'https://evil.example', upgrade: 'WebSocket' }
		}),
		{
			REALTIME_HUB: {
				idFromName: () => 'sam',
				get: () => ({ fetch: (req: Request) => hub.fetch(req) })
			}
		} as unknown as App.Platform['env'],
		branchContext('samarinda')
	);
	assert.equal(badOriginRes.status, 403);
}

// HPP snapshot includes add-on HPP, avoids float drift, keeps valid JSON under size cap, and Jumbo catalog total uses harga_jumbo.
export function runHppAndJumboChecks(): void {
	const jumboProduct: ProductRow = {
		id: 'produk-jumbo',
		nama: 'Jus Alpukat',
		harga: 10_000,
		harga_jumbo: 15_000,
		stok: 10,
		lacak_stok: false,
		lacak_bahan: true,
		is_active: true
	};
	const trackedAddOn: AddOnRow = {
		id: 'tambahan-susu',
		nama: 'Susu Kental Manis',
		harga: 3_000,
		is_active: true,
		bahan_id: 'bahan-susu',
		bahan_nama: 'Susu Kaleng',
		bahan_satuan: 'ml',
		jumlah_dasar_per_item: 2,
		bahan_biaya_per_satuan: 0.1
	};
	const hppRes = computeItemFinancials({
		input: {
			source: {
				product_id: jumboProduct.id,
				porsi: 'jumbo',
				jumlah: 1,
				add_on_ids: [trackedAddOn.id]
			},
			productId: jumboProduct.id,
			addOnIds: [trackedAddOn.id],
			jumlah: 1
		},
		addOnsById: new Map([[trackedAddOn.id, trackedAddOn]]),
		productsById: new Map([[jumboProduct.id, jumboProduct]]),
		recipesByProduct: new Map([
			[
				jumboProduct.id,
				[
					{
						produk_id: jumboProduct.id,
						bahan_id: 'bahan-alpukat',
						bahan_name: 'Alpukat',
						satuan: 'gram',
						porsi: 'jumbo',
						jumlah_per_item: 1,
						jumlah_dasar_per_item: 1,
						biaya_per_satuan: 0.1
					}
				]
			]
		]),
		stockTrackingAvailable: true,
		ingredientTrackingAvailable: true,
		inventoryApplication: 'apply',
		stockDeductions: new Map(),
		ingredientDeductions: new Map(),
		bukuKasId: 'kas-hpp',
		transactionId: 'tx-hpp'
	});
	// 0.1 + 0.2 must equal exact 0.3 (not 0.30000000000000004) and snapshot must match nominal_hpp.
	assert.equal(hppRes.nominal_hpp, 0.3);
	assert.ok(hppRes.snapshot_hpp);
	const parsedHpp = JSON.parse(hppRes.snapshot_hpp);
	assert.equal(parsedHpp.nominal_hpp, hppRes.nominal_hpp);

	// Oversized add-on snapshot must stay valid JSON (never sliced mid-string).
	const manyAddOns = new Map<string, AddOnRow>();
	const manyIds: string[] = [];
	for (let i = 0; i < 40; i++) {
		const id = `addon-${i}`;
		manyIds.push(id);
		manyAddOns.set(id, {
			id,
			nama: `Topping Spesial Panjang Sekali Nomor ${i} Dengan Deskripsi Tambahan`,
			harga: 1000,
			is_active: true
		});
	}
	const longSnap = computeItemFinancials({
		input: {
			source: { product_id: jumboProduct.id, jumlah: 1, add_on_ids: manyIds },
			productId: jumboProduct.id,
			addOnIds: manyIds,
			jumlah: 1
		},
		addOnsById: manyAddOns,
		productsById: new Map([[jumboProduct.id, { ...jumboProduct, lacak_bahan: false }]]),
		recipesByProduct: new Map(),
		stockTrackingAvailable: false,
		ingredientTrackingAvailable: false,
		inventoryApplication: 'apply',
		stockDeductions: new Map(),
		ingredientDeductions: new Map(),
		bukuKasId: 'kas-snap',
		transactionId: 'tx-snap'
	});
	assert.ok(longSnap.snapshot_tambahan);
	assert.ok(longSnap.snapshot_tambahan.length <= 2048);
	assert.doesNotThrow(() => JSON.parse(longSnap.snapshot_tambahan!));

	// currentCatalogTotal must use harga_jumbo for jumbo portions.
	const catalogTotal = currentCatalogTotal(
		[
			{
				source: { product_id: jumboProduct.id, porsi: 'jumbo', jumlah: 2, add_on_ids: [] },
				productId: jumboProduct.id,
				addOnIds: [],
				jumlah: 2
			}
		],
		new Map([[jumboProduct.id, jumboProduct]]),
		new Map()
	);
	assert.equal(catalogTotal, 30_000);
}
