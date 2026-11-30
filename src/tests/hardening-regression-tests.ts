import assert from 'node:assert/strict';
import type { D1Database } from '@cloudflare/workers-types';
import {
	isAllowedProductImageMime,
	isPublicProductImageKey,
	productImageExtension
} from '$lib/server/r2ObjectPolicy';
import { containsPosLedger } from '$lib/server/ledgerPolicy';
import { isProtectedPage, parsePageList } from '$lib/server/pageAccess';
import { constantTimeEqual } from '$lib/server/secureCompare';
import { buildDailySummaryReversalStatements } from '$lib/server/dailySummary';
import { buildLaporanAggregate } from '$lib/server/reportQueries';
import { computeItemFinancials } from '$lib/server/checkout/financials';
import { currentCatalogTotal } from '$lib/server/checkout/itemInputs';
import { buildCheckoutStatements } from '$lib/server/checkout/statementBuilder';
import { CHECKOUT_MAX_LINE_ITEMS, checkoutItemCountError } from '$lib/server/checkout/utils';
import type { AddOnRow, ComputedTransactionItem, ProductRow } from '$lib/server/checkout/types';
import { getBestSellersSummary, getWeeklyIncomeSummary } from '$lib/server/dashboardQueries';
import type { DrizzleDb } from '$lib/server/branchResolver';
import { parseDataLimit } from '$lib/server/dataPagination';
import { RealtimeDurableObject } from '$lib/server/realtimeDurableObject.js';
import { consumeRateLimit } from '$lib/server/rateLimit';
import { connectRealtimeForBranch } from '$lib/server/realtimeRequestHandler';
import { branchContext } from '$lib/server/branchResolver';

assert.equal(isPublicProductImageKey('produk/123e4567-e89b-12d3-a456-426614174000.webp'), true);
assert.equal(isPublicProductImageKey('arsip/samarinda/arsip.json'), false);
assert.equal(isPublicProductImageKey('produk/../arsip.json'), false);
assert.equal(isPublicProductImageKey('produk/not-a-uuid.exe'), false);
assert.equal(isAllowedProductImageMime('image/jpeg'), true);
assert.equal(isAllowedProductImageMime('image/svg+xml'), false);
assert.equal(productImageExtension('image/jpeg'), 'jpg');

assert.equal(containsPosLedger([{ sumber: 'catat' }, { sumber: 'POS' }]), true);
assert.equal(containsPosLedger([{ sumber: 'catat' }]), false);
assert.deepEqual(parsePageList('["laporan","catat",7]'), ['laporan', 'catat']);
assert.deepEqual(parsePageList(['beranda', null]), ['beranda']);
assert.throws(() => parsePageList('{bad-json'));
assert.equal(isProtectedPage('laporan'), true);
assert.equal(isProtectedPage('admin'), false);
assert.equal(constantTimeEqual('1234', '1234'), true);
assert.equal(constantTimeEqual('1234', '1235'), false);
assert.equal(constantTimeEqual('1234', '12345'), false);
assert.equal(checkoutItemCountError(Array(CHECKOUT_MAX_LINE_ITEMS).fill({})), null);
assert.match(
	checkoutItemCountError(Array(CHECKOUT_MAX_LINE_ITEMS + 1).fill({})) || '',
	/Maksimal 100/
);
assert.equal(parseDataLimit(null), 200);
assert.equal(parseDataLimit('25'), 25);
assert.equal(parseDataLimit(null, 50), 50);
assert.throws(
	() => parseDataLimit('0'),
	(error: unknown) => {
		const candidate = error as { status?: unknown; body?: { message?: unknown } };
		return (
			candidate.status === 400 &&
			typeof candidate.body?.message === 'string' &&
			/antara 1 dan 500/.test(candidate.body.message)
		);
	}
);
assert.throws(() => parseDataLimit('-1'), /bilangan bulat/);
assert.throws(() => parseDataLimit('501'), /antara 1 dan 500/);

import { parseDataRequirements } from '../lib/server/ai/prompts';

const reqParsed = parseDataRequirements(
	{ periode: { start: '2026-09-01', end: '2026-09-02' } },
	'2026-09-02'
);
assert.equal(reqParsed.periode.start, '2026-09-01');
assert.equal(reqParsed.periode.end, '2026-09-02');
assert.throws(() => parseDataRequirements('invalid', '2026-09-02'), /output bukan object/);

type FakeStatement = {
	sql: string;
	values: unknown[];
	bind: (...values: unknown[]) => FakeStatement;
	first: () => Promise<unknown>;
	all: () => Promise<{ results: unknown[] }>;
};

function reversalDb(options?: { found?: boolean }) {
	let batchCalls = 0;
	const db = {
		prepare(sql: string): FakeStatement {
			const statement: FakeStatement = {
				sql,
				values: [],
				bind(...values) {
					statement.values = values;
					return statement;
				},
				async first() {
					if (options?.found === false) return null;
					return {
						tanggal_penjualan: '2026-07-03',
						metode_bayar: 'tunai',
						item_qty: 2,
						gross: 30_000,
						hpp: 12_000
					};
				},
				async all() {
					return {
						results: [{ produk_id: 'produk-1', jumlah: 2, gross: 30_000 }]
					};
				}
			};
			return statement;
		},
		async batch() {
			batchCalls += 1;
			return [];
		}
	};
	return {
		db: db as unknown as D1Database,
		batchCalls: () => batchCalls
	};
}

const reversal = reversalDb();
const built = await buildDailySummaryReversalStatements(reversal.db, 'samarinda', 'transaction-1');
assert.equal(built.found, true);
assert.equal(built.statements.length, 2);
assert.equal(reversal.batchCalls(), 0, 'builder tidak boleh commit batch sendiri');

const missingReversal = await buildDailySummaryReversalStatements(
	reversalDb({ found: false }).db,
	'samarinda',
	'missing'
);
assert.deepEqual(missingReversal, { found: false, statements: [] });

const failingReportDb = {
	prepare() {
		return {
			bind() {
				return this;
			},
			async first() {
				throw new Error('D1 unavailable');
			},
			async all() {
				throw new Error('D1 unavailable');
			}
		};
	}
} as unknown as D1Database;
await assert.rejects(
	() => buildLaporanAggregate(failingReportDb, 'samarinda', '2026-07-01', '2026-07-03'),
	/D1 unavailable/
);

const failingDashboardDb = {
	select() {
		return {
			from() {
				return {
					where() {
						return {
							orderBy() {
								return Promise.reject(new Error('dashboard unavailable'));
							}
						};
					}
				};
			}
		};
	}
} as unknown as DrizzleDb;
await assert.rejects(
	() =>
		getWeeklyIncomeSummary(
			failingDashboardDb,
			'samarinda',
			'2026-07-01T00:00:00.000Z',
			'2026-07-03T00:00:00.000Z'
		),
	/dashboard unavailable/
);

const failingBestSellerDb = {
	prepare() {
		return {
			bind() {
				return this;
			},
			async all() {
				throw new Error('best seller unavailable');
			}
		};
	}
} as unknown as D1Database;
await assert.rejects(
	() =>
		getBestSellersSummary(
			failingBestSellerDb,
			'samarinda',
			'2026-07-01T00:00:00.000Z',
			'2026-07-03T00:00:00.000Z'
		),
	/best seller unavailable/
);

const product: ProductRow = {
	id: 'produk-1',
	nama: 'Jus Mangga',
	harga: 10_000,
	stok: 12,
	lacak_stok: true,
	lacak_bahan: false,
	is_active: true
};
const addOn: AddOnRow = {
	id: 'tambahan-1',
	nama: 'Jelly',
	harga: 2_000,
	is_active: true
};
const stockDeductions = new Map<string, { nama: string; jumlah: number }>();
const computed = computeItemFinancials({
	input: {
		source: { product_id: product.id, jumlah: 2, add_on_ids: [addOn.id] },
		productId: product.id,
		addOnIds: [addOn.id],
		jumlah: 2
	},
	addOnsById: new Map([[addOn.id, addOn]]),
	productsById: new Map([[product.id, product]]),
	recipesByProduct: new Map(),
	stockTrackingAvailable: true,
	ingredientTrackingAvailable: false,
	inventoryApplication: 'apply',
	stockDeductions,
	ingredientDeductions: new Map(),
	bukuKasId: 'kas-1',
	transactionId: 'transaction-1'
});
assert.equal(computed.harga, 12_000);
assert.equal(computed.nominal, 24_000);
assert.equal(stockDeductions.get(product.id)?.jumlah, 2);

const preparedStatements: FakeStatement[] = [];
const statementDb = {
	prepare(sql: string) {
		const statement: FakeStatement = {
			sql,
			values: [],
			bind(...values) {
				statement.values = values;
				return statement;
			},
			async first() {
				return null;
			},
			async all() {
				return { results: [] };
			}
		};
		preparedStatements.push(statement);
		return statement;
	}
} as unknown as D1Database;
const statementItem: ComputedTransactionItem = {
	id: 'item-1',
	buku_kas_id: 'kas-1',
	produk_id: 'produk-1',
	nama_kustom: null,
	jumlah: 2,
	nominal: 24_000,
	harga: 12_000,
	product_name: 'Jus Mangga',
	harga_dasar: 10_000,
	total_tambahan: 2_000,
	snapshot_tambahan: '[{"id":"tambahan-1"}]',
	gula: 'normal',
	es: 'normal',
	catatan: null,
	snapshot_hpp: null,
	nominal_hpp: 8_000,
	transaction_id: 'transaction-1'
};
const builtCheckout = buildCheckoutStatements({
	db: statementDb,
	branch: 'samarinda',
	items: [statementItem],
	stockDeductions: new Map([['produk-1', { nama: 'Jus Mangga', jumlah: 2 }]]),
	ingredientDeductions: new Map([
		['bahan-1', { nama: 'Mangga', satuan: 'gram', jumlah: 200, products: ['Jus Mangga'] }]
	]),
	totalAmount: 24_000,
	totalQty: 2,
	totalHpp: 8_000,
	paymentMethod: 'tunai',
	customerName: 'Ayu',
	salesDate: '2026-07-03',
	bukuKasId: 'kas-1',
	transactionId: 'transaction-1',
	createdAt: '2026-07-03T06:00:00.000Z',
	idSesiToko: 'sesi-1',
	idempotencyKey: 'idempotency-1',
	session: { userId: 'kasir-1', username: 'kasir' },
	capabilities: {
		stockTrackingAvailable: true,
		ingredientTrackingAvailable: true,
		idempotencyAvailable: true,
		salesSummaryAvailable: true,
		transactionSnapshotAvailable: true,
		nomorHarianAvailable: true
	},
	stockPolicy: {
		mode: 'tracked',
		revision: 0,
		disabled_at: null,
		reconciled_at: null,
		updated_at: null
	},
	inventoryApplication: 'apply'
});
assert.equal(builtCheckout.length, 7);
assert.equal(preparedStatements.length, 7);
assert.equal(
	preparedStatements.some((statement) => statement.sql.includes('INSERT INTO buku_kas')),
	true
);
assert.equal(
	preparedStatements.some((statement) =>
		statement.sql.includes('INSERT INTO ringkasan_penjualan_harian')
	),
	true
);
assert.equal(
	preparedStatements.every(
		(statement) => !statement.sql.includes('cabang_id') || statement.values.includes('samarinda')
	),
	true
);

// DO rate-limit: fail closed on limit <= 0, no KV expirationTtl option, alarm prunes expired keys.
{
	const store = new Map<string, unknown>();
	const putOptions: unknown[] = [];
	let alarmAt: number | null = null;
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
{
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

console.log('Hardening regression tests passed.');
