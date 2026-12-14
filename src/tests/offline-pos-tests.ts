import { kioskItemNames, kioskLocalCards, coordinatorCard } from '../lib/utils/productionOrders';
import { mergeQueueWithLocal } from '../lib/utils/orderQueueLocal';
import assert from 'node:assert/strict';
import {
	buildPendingTransactionExport,
	classifySyncFailure,
	getPendingDedupeKey,
	getRetryDelayMs,
	hasPendingCatat,
	pendingForOperator,
	pendingNeedsAttention,
	pendingSummary,
	retryableByOperator,
	samePendingCatat,
	isPendingReady,
	normalizePendingTransaction,
	selectSyncablePendings
} from '../lib/utils/offlineQueue';
import {
	clearOfflineSessionSnapshot,
	isOfflinePosPath,
	markManagedCashierSession,
	persistOfflineSessionSnapshot,
	readOfflineSessionSnapshot
} from '../lib/auth/offlineSession';
import {
	applyQuoteToCart,
	buildCheckoutItems,
	hasOfflinePriceTokens,
	parseCheckoutResponse,
	parseQuoteResponse
} from '../lib/utils/posCheckout';
import type { CartItem } from '../lib/types/cart';
import type { KioskPosSession } from '../lib/services/kioskPosSession';
import { queueKioskSale, type KioskPendingSale } from '../lib/services/kioskSaleOutbox';
import {
	captureOfflineSummary,
	readOfflineSummary,
	readOfflineSummaryScope,
	summarizePendingSales
} from '../lib/services/offlineSummary';
import {
	readKioskOfflineSession,
	rememberKioskOfflineSession
} from '../lib/auth/kioskOfflineSession';
import {
	captureOfflineRecords,
	readOfflineRecords,
	clearOfflineRecords
} from '../lib/services/offlineRecords';

class MemoryStorage {
	private values = new Map<string, string>();

	getItem(key: string) {
		return this.values.get(key) ?? null;
	}

	setItem(key: string, value: string) {
		this.values.set(key, value);
	}

	removeItem(key: string) {
		this.values.delete(key);
	}
}

const now = Date.parse('2026-06-19T00:00:00.000Z');

const device = new MemoryStorage();
clearOfflineSessionSnapshot(device);
device.setItem('selectedBranch', 'samarinda');
markManagedCashierSession(device);
const kiosk: KioskPosSession = {
	scope: 'operasional',
	branch: 'samarinda' as KioskPosSession['branch'],
	userId: 'cashier-test',
	username: 'Kasir Uji',
	expiresAt: now + 60000,
	catalogExpiresAt: now + 20000,
	pinRequired: false,
	shiftStatus: {
		state: 'open',
		id: 'shift-test',
		openingCash: 0,
		salesSummary: { cashSales: 0, nonCashSales: 0, expectedCash: 0, saleCount: 0 }
	},
	products: [
		{
			id: 'juice',
			nama: 'Jus Uji',
			harga: 10000,
			hargaJumbo: null,
			tipe: 'minuman',
			gambar: '/img/192x192.png',
			deskripsi: 'Menu uji',
			category: null,
			addOns: []
		}
	]
};
rememberKioskOfflineSession(kiosk, device, now);
assert.deepEqual(readKioskOfflineSession(device, now), kiosk);
assert.equal(
	readKioskOfflineSession(device, now + 20000),
	null,
	'catalog expiry is enforced independently of the session'
);
rememberKioskOfflineSession({ ...kiosk, pairedWebSession: true }, device, now);
assert.equal(
	readKioskOfflineSession(device, now),
	null,
	'paired cookie cannot inherit a different web identity'
);
device.setItem('selectedBranch', 'berau');
rememberKioskOfflineSession(kiosk, device, now);
assert.equal(
	readKioskOfflineSession(device, now),
	null,
	'branch selection cannot reuse a cached shift from another branch'
);
device.setItem('selectedBranch', 'samarinda');
clearOfflineSessionSnapshot(device);
assert.equal(
	readKioskOfflineSession(device, now),
	null,
	'logout invalidates the snapshot even if browser storage still holds it'
);

{
	const summaryDevice = new MemoryStorage();
	const originalNow = Date.now;
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
	Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: summaryDevice });
	Date.now = () => now;
	try {
		clearOfflineSessionSnapshot(summaryDevice);
		summaryDevice.setItem('selectedBranch', 'samarinda');
		persistOfflineSessionSnapshot(
			{ id: 'cashier-test', branch: 'samarinda', role: 'kasir' },
			now + 3_600_000,
			summaryDevice
		);
		const scope = readOfflineSummaryScope();
		assert.ok(scope);
		const totals = { startDate: '2026-06-19', endDate: '2026-06-19', income: 50000 };
		assert.equal(captureOfflineSummary('laporan', scope, new Response('{}')), undefined);
		assert.equal(readOfflineSummary('laporan', scope), null);
		const granted = new Response('{}', { headers: { 'X-Zpos-Offline-Summary': scope.userId } });
		captureOfflineSummary('laporan', scope, granted)?.(totals);
		const summary = readOfflineSummary('laporan', scope);
		assert.ok(summary);
		assert.equal(summary.income, 50000);
		assert.equal(readOfflineSummary('beranda', scope), null);
		assert.equal(readOfflineSummary('laporan', { ...scope, branch: 'berau' }), null);
		assert.equal(readOfflineSummary('laporan', { ...scope, userId: 'other-user' }), null);
		assert.equal(readOfflineSummary('laporan', scope, now + 30 * 60_000), null);

		for (const kind of ['catat', 'struk'] as const) {
			const localCopy = captureOfflineRecords<{ id: string }>(kind);
			localCopy.observe(new Response('{}'));
			localCopy.store([{ id: 'owned-row' }]);
			assert.equal(readOfflineRecords(kind), null);
			const authorized = captureOfflineRecords<{ id: string }>(kind);
			authorized.observe(new Response('{}', { headers: { 'X-Zpos-Offline-User': scope.userId } }));
			authorized.store([{ id: 'owned-row' }]);
			assert.deepEqual(readOfflineRecords(kind)?.rows, [{ id: 'owned-row' }]);
			assert.equal(readOfflineRecords(kind, now + 30 * 60_000), null);
			summaryDevice.setItem('selectedBranch', 'berau');
			assert.equal(readOfflineRecords(kind), null);
			summaryDevice.setItem('selectedBranch', 'samarinda');
			const late = captureOfflineRecords<{ id: string }>(kind);
			const lateUnobserved = captureOfflineRecords<{ id: string }>(kind);
			const grant = new Response('{}', { headers: { 'X-Zpos-Offline-User': scope.userId } });
			late.observe(grant);
			captureOfflineRecords(kind).observe(new Response('{}', { status: 403 }));
			late.store([{ id: 'authorized-before-denial' }]);
			lateUnobserved.observe(grant);
			lateUnobserved.store([{ id: 'arrived-after-denial' }]);
			assert.equal(readOfflineRecords(kind), null);
			const newGrant = captureOfflineRecords<{ id: string }>(kind);
			newGrant.observe(grant);
			newGrant.store([{ id: 'fresh-authorization' }]);
			captureOfflineRecords(kind).observe(new Response('{}', { status: 503 }));
			assert.deepEqual(readOfflineRecords(kind)?.rows, [{ id: 'fresh-authorization' }]);
		}
		const baseCatat = { id: 'stable-id', sumber: 'catat', queued_catat_user_id: scope.userId };
		const catatKey = getPendingDedupeKey(
			normalizePendingTransaction(baseCatat, { now, branch: 'samarinda' })
		);
		assert.ok(catatKey);
		assert.notEqual(
			catatKey,
			getPendingDedupeKey(normalizePendingTransaction(baseCatat, { now, branch: 'berau' }))
		);
		clearOfflineRecords();

		const localSale: KioskPendingSale = {
			sale: {
				id: 'local-test',
				shiftId: 'shift-test',
				payment: 'tunai',
				cash: 12000,
				customerName: 'Uji',
				qrisConfirmed: false,
				lines: [{ productId: 'juice', qty: 2, unitPrice: 5000, portion: 'reguler', addOnIds: [] }]
			},
			queuedAt: now + 1,
			review: null,
			attempts: 0,
			retryAt: 0
		};
		const localQrisSale: KioskPendingSale = {
			...localSale,
			sale: {
				...localSale.sale,
				id: 'local-qris-test',
				payment: 'qris',
				cash: 10000,
				qrisConfirmed: true
			}
		};
		const deviceSale = { ...localSale, itemNames: kioskItemNames(localSale.sale, kiosk.products) };
		const cards = kioskLocalCards([
			deviceSale,
			localQrisSale,
			{ ...localSale, review: 'Konflik' },
			{ ...localQrisSale, sale: { ...localQrisSale.sale, qrisConfirmed: false } }
		]);
		assert.equal(cards.length, 2);
		assert.equal(cards[0].items[0].nama, 'Jus Uji (Reguler)');
		assert.equal(cards[0].nomor_harian, null);
		assert.equal(cards[0].idempotency_key, 'kiosk:local-test');
		const coordinator = coordinatorCard({
			key: cards[0].idempotency_key,
			sequence: 2,
			number: 7,
			customer: 'Uji',
			time: cards[0].waktu,
			completed: null,
			items: cards[0].items
		});
		const merged = mergeQueueWithLocal([], [], [], scope.branch, scope.userId, [
			coordinator,
			cards[0]
		]);
		assert.equal(merged.length, 1);
		assert.equal(merged[0].nomor_harian, 7);
		// The checkout insert can reach subscribers just before the completion update.
		const prepared = {
			...coordinator,
			preparation_state: 'done' as const,
			preparation_completed_at: cards[0].waktu
		};
		const official = {
			...coordinator,
			buku_kas_id: 'ledger',
			transaction_id: 'official',
			metode_bayar: 'tunai',
			nominal: 10000,
			jumlah: 2,
			tanggal_nomor: null,
			preparation_completed_by: null,
			items: []
		};
		const during = mergeQueueWithLocal([official], [], [], scope.branch, scope.userId, [
			prepared,
			cards[0]
		]);
		assert.equal(during.length, 1);
		assert.equal(during[0].transaction_id, 'official');
		assert.equal(during[0].preparation_state, 'done');
		const reopened = mergeQueueWithLocal(
			[{ ...official, preparation_revision: 2 }],
			[],
			[],
			scope.branch,
			scope.userId,
			[prepared]
		);
		assert.equal(reopened[0].preparation_state, 'processing');
		assert.deepEqual(
			summarizePendingSales(
				[
					localSale,
					localSale,
					localQrisSale,
					{
						...localSale,
						sale: { ...localSale.sale, id: 'rejected-test' },
						review: 'Shift berubah'
					}
				],
				summary,
				'shift-test'
			),
			{ count: 2, amount: 20000, reviewCount: 1, estimate: 70000 }
		);
		await assert.rejects(
			() =>
				queueKioskSale(
					{ branch: 'samarinda', userId: 'cashier-test' },
					{ ...localQrisSale.sale, qrisConfirmed: false },
					now + 1
				),
			/Periksa pembayaran QRIS/
		);
		assert.equal(summarizePendingSales([localSale], summary, 'different-shift').count, 0);
		assert.equal(
			summarizePendingSales([{ ...localSale, queuedAt: now + 86_400_000 }], summary).count,
			0
		);
		assert.equal(summarizePendingSales([{ ...localSale, queuedAt: now }], summary).estimate, null);
		assert.equal(summarizePendingSales([{ ...localSale, attempts: 1 }], summary).estimate, null);
		assert.equal(summarizePendingSales([], summary).estimate, null);

		captureOfflineSummary('laporan', scope, new Response('{}', { status: 403 }));
		assert.equal(readOfflineSummary('laporan', scope), null);
		const late = captureOfflineSummary('laporan', scope, granted);
		clearOfflineSessionSnapshot(summaryDevice);
		late?.(totals);
		assert.equal(readOfflineSummaryScope(), null);
		assert.equal(readOfflineSummary('laporan', scope), null);
	} finally {
		Date.now = originalNow;
		if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
		else Reflect.deleteProperty(globalThis, 'localStorage');
	}
}

const normalized = normalizePendingTransaction(
	{
		type: 'pos_transaction',
		request: { idempotency_key: 'checkout-12345678' }
	},
	{ now, queueId: 'queue-1' }
);
assert.equal(normalized.queue_id, 'queue-1');
assert.equal(normalized.status, 'pending');
assert.equal(normalized.attempt_count, 0);
assert.equal(normalized.next_attempt_at, 0);
assert.equal(getPendingDedupeKey(normalized), 'pos:checkout-12345678');

const manualTransaction = normalizePendingTransaction(
	{ queue_id: 'manual-1', id: 'kas-1', sumber: 'catat' },
	{ now }
);
assert.equal(manualTransaction.queue_id, 'manual-1');
assert.equal(manualTransaction.status, 'pending');
assert.equal(manualTransaction.created_at, '2026-06-19T00:00:00.000Z');

assert.equal(getRetryDelayMs(1), 1_000);
assert.equal(getRetryDelayMs(2), 2_000);
assert.equal(getRetryDelayMs(20), 300_000);
assert.equal(classifySyncFailure(401), 'auth');
assert.equal(classifySyncFailure(409), 'conflict');
assert.equal(classifySyncFailure(429), 'rate_limit');
assert.equal(classifySyncFailure(503), 'server');
assert.equal(classifySyncFailure(), 'network');

assert.equal(isPendingReady(normalized, now), true);
const quotaDeferred = normalizePendingTransaction(
	{
		type: 'pos_transaction',
		next_attempt_at: now + 3_000,
		request: { idempotency_key: 'quota-deferred-12345678' }
	},
	{ now, branch: 'samarinda' }
);
assert.equal(quotaDeferred.next_attempt_at, now + 3_000);
assert.equal(isPendingReady(quotaDeferred, now + 500), false);
assert.equal(isPendingReady(quotaDeferred, now + 3_000), true);
assert.equal(
	isPendingReady(
		{ ...normalized, status: 'failed', failure_kind: 'auth', next_attempt_at: 0 },
		now
	),
	false
);
assert.equal(
	isPendingReady(
		{
			...normalized,
			status: 'syncing',
			updated_at: new Date(now - 6 * 60_000).toISOString()
		},
		now
	),
	true
);

const storage = new MemoryStorage();
const expiresAt = Date.now() + 60_000;
persistOfflineSessionSnapshot({ id: 'u1', role: 'kasir' }, expiresAt, storage);
assert.equal(readOfflineSessionSnapshot(storage)?.user.role, 'kasir');
assert.equal(readOfflineSessionSnapshot(storage, expiresAt + 1), null);
assert.equal(isOfflinePosPath('/pos'), true);
assert.equal(isOfflinePosPath('/pos/bayar'), true);
assert.equal(isOfflinePosPath('/laporan'), false);

const exportPayload = buildPendingTransactionExport(
	[
		{
			...normalized,
			request: {
				idempotency_key: 'checkout-12345678',
				quote_token: 'signed-price-token',
				origin_device_token: 'device-bearer-must-not-export',
				device_token: 'device-token-must-not-export',
				password: 'must-not-export',
				csrfToken: 'must-not-export',
				headers: {
					Accept: 'application/json',
					Authorization: 'Bearer must-not-export',
					Cookie: 'zatiaras_sid=must-not-export',
					'X-CSRF-Token': 'must-not-export'
				}
			}
		}
	],
	now
);
assert.equal(exportPayload.version, 1);
assert.equal(exportPayload.exported_at, '2026-06-19T00:00:00.000Z');
const exportedRequest = exportPayload.transactions[0].request as Record<string, unknown>;
assert.equal(exportedRequest.quote_token, 'signed-price-token');
assert.equal('origin_device_token' in exportedRequest, false);
assert.equal('device_token' in exportedRequest, false);
assert.equal('password' in exportedRequest, false);
assert.equal('csrfToken' in exportedRequest, false);
const exportedHeaders = exportedRequest.headers as Record<string, unknown>;
assert.equal(exportedHeaders.Accept, 'application/json');
assert.equal('Authorization' in exportedHeaders, false);
assert.equal('Cookie' in exportedHeaders, false);
assert.equal('X-CSRF-Token' in exportedHeaders, false);

import { catalogStore, pendingTransactionStore } from '../lib/utils/idbStores';

// Functional store and branch scoping tests
assert.ok(catalogStore);
assert.ok(pendingTransactionStore);
assert.notEqual(catalogStore, pendingTransactionStore);

// Branch isolation in pending transaction normalization
const samarindaTrx = normalizePendingTransaction(
	{ type: 'pos_transaction', request: { total: 10_000 } },
	{ branch: 'samarinda' }
);
assert.equal(samarindaTrx.branch, 'samarinda');

const balikpapanTrx = normalizePendingTransaction(
	{ type: 'pos_transaction', request: { total: 15_000 } },
	{ branch: 'balikpapan' }
);
assert.equal(balikpapanTrx.branch, 'balikpapan');
const legacyTrx = normalizePendingTransaction({
	type: 'pos_transaction',
	request: { total: 20_000 }
});
assert.equal(
	legacyTrx.requires_owner_review,
	true,
	'Legacy unassigned item must require owner review'
);

const receiptSample = { total_amount: 50_000, items: [] };
const receiptTrx = normalizePendingTransaction({
	type: 'pos_transaction',
	request: { total: 50_000 },
	receipt: receiptSample
});
assert.deepEqual(
	receiptTrx.receipt,
	receiptSample,
	'Pending transaction must preserve committed receipt'
);

{
	const note = normalizePendingTransaction({
		queue_id: 'catat-review',
		branch: 'samarinda',
		sumber: 'catat',
		id: 'cash-out',
		id_sesi_toko: 'shift-a',
		queued_catat_user_id: 'kasir-a',
		tipe: 'out',
		nominal: 7500,
		metode_bayar: 'tunai',
		waktu: '2026-10-05T00:00:00.000Z',
		deskripsi: 'Belanja es'
	});
	const cashier = { id: 'kasir-a', branch: note.branch, role: 'kasir' };
	const owner = { id: 'owner', branch: note.branch, role: 'pemilik' };
	assert.deepEqual(pendingSummary(note), {
		code: 'Belanja es',
		total: 7500,
		payment: 'tunai',
		createdAt: note.waktu,
		direction: 'Pengeluaran'
	});
	assert.equal(samePendingCatat(note, { ...note, attempt_count: 2 }), true);
	assert.equal(samePendingCatat(note, { ...note, nominal: 7200 }), false);
	assert.equal(samePendingCatat(note, { ...note, id_sesi_toko: 'other' }), false);
	assert.equal(hasPendingCatat([note], note.branch, 'shift-a'), true);
	assert.equal(hasPendingCatat([note], note.branch, 'shift-b'), false);
	assert.equal(hasPendingCatat([note], 'berau', 'shift-a'), false);
	assert.deepEqual(pendingForOperator([note], cashier), [note]);
	assert.deepEqual(pendingForOperator([note], owner), []);
	assert.deepEqual(pendingForOperator([note], undefined), []);
	assert.equal(retryableByOperator(note, cashier), true);
	assert.equal(retryableByOperator(note, owner), false);
	const conflict = normalizePendingTransaction({
		...note,
		status: 'failed',
		failure_kind: 'conflict'
	});
	assert.equal(pendingForOperator([conflict], owner)[0].requires_owner_review, true);
	assert.deepEqual(pendingForOperator([conflict], { ...cashier, id: 'kasir-b' }), []);
	assert.deepEqual(pendingForOperator([conflict], { ...owner, branch: 'berau' }), []);
	assert.equal(retryableByOperator(conflict, cashier), false);
	assert.equal(pendingNeedsAttention(conflict), true);
	assert.equal(pendingNeedsAttention({ ...conflict, failure_kind: 'auth' }), true);
	for (const kind of ['network', 'rate_limit', 'server'] as const) {
		assert.equal(pendingNeedsAttention({ ...conflict, failure_kind: kind }), false);
	}
	assert.deepEqual(
		selectSyncablePendings([conflict], {
			activeBranch: note.branch,
			queueIds: new Set([note.queue_id]),
			force: true
		}),
		[]
	);
}

// Kontrak klien checkout POS (utils/posCheckout).
{
	const tokened: CartItem = {
		product: { id: 7, nama: 'Jus', harga: 10_000, tipe: 'minuman', price_token: 'p7' },
		jumlah: 2,
		porsi: 'jumbo',
		addOns: [{ id: 3, nama: 'Keju', harga: 2_000, price_token: 'a3' }],
		gula: 'less',
		es: '',
		catatan: ''
	};
	const custom: CartItem = {
		product: { id: 'custom-1', nama: 'Titipan', harga: 5_000, tipe: 'custom' },
		jumlah: 1,
		addOns: [],
		gula: '',
		es: '',
		catatan: 'bungkus'
	};
	assert.deepEqual(buildCheckoutItems([tokened, custom]), [
		{
			product_id: 7,
			nama_kustom: null,
			custom_price: null,
			jumlah: 2,
			add_on_ids: [3],
			porsi: 'jumbo',
			gula: 'less',
			es: null,
			catatan: null,
			product_price_token: 'p7',
			add_on_price_tokens: ['a3']
		},
		{
			product_id: null,
			nama_kustom: 'Titipan',
			custom_price: 5_000,
			jumlah: 1,
			add_on_ids: [],
			porsi: 'reguler',
			gula: null,
			es: null,
			catatan: 'bungkus',
			product_price_token: null,
			add_on_price_tokens: []
		}
	]);

	const now = Date.parse('2026-06-29T08:00:00.000Z');
	const future = '2026-06-29T09:00:00.000Z';
	assert.equal(hasOfflinePriceTokens([tokened, custom], future, now), true);
	assert.equal(hasOfflinePriceTokens([tokened], '2026-06-29T07:00:00.000Z', now), false);
	assert.equal(hasOfflinePriceTokens([tokened], null, now), false, 'katalog tanpa expiry ditolak');
	assert.equal(
		hasOfflinePriceTokens(
			[{ ...tokened, product: { ...tokened.product, price_token: undefined } }],
			future,
			now
		),
		false,
		'produk tanpa token ditolak'
	);
	assert.equal(
		hasOfflinePriceTokens(
			[{ ...tokened, addOns: [{ id: 3, nama: 'Keju', harga: 2_000 }] }],
			future,
			now
		),
		false,
		'topping tanpa token ditolak'
	);

	const quote = {
		ok: true,
		quote_token: 'q1',
		expires_at: future,
		total_amount: 30_000,
		total_qty: 2,
		items: [
			{
				source: {},
				product_name: 'Jus Mangga',
				product_price: 13_000,
				add_ons: [{ id: '3', nama: 'Keju', harga: 2_000 }],
				line_total: 30_000
			}
		]
	};
	assert.equal(parseQuoteResponse(quote, 1).quote_token, 'q1');
	assert.throws(() => parseQuoteResponse(quote, 2), /quote POS tidak valid/, 'jumlah baris beda');
	assert.throws(() => parseQuoteResponse({ ...quote, quote_token: '' }, 1), /tidak valid/);
	assert.throws(() => parseQuoteResponse(null, 1), /tidak valid/);

	const [quoted] = applyQuoteToCart([tokened], quote);
	assert.equal(quoted.product.nama, 'Jus Mangga');
	assert.equal(quoted.product.harga, 13_000);
	assert.equal(quoted.product.price_token, 'p7', 'atribut lokal produk tetap');
	assert.deepEqual(quoted.addOns, [
		{ id: '3', nama: 'Keju', harga: 2_000, price_token: 'a3', is_active: true }
	]);

	assert.throws(() => parseCheckoutResponse({ ok: true, data: { total_amount: 1 } }), /transaksi/);
	assert.throws(() => parseCheckoutResponse({ ok: false }), /transaksi/);
	assert.equal(
		parseCheckoutResponse({ ok: true, data: { total_amount: 1, receipt: receiptSample } })
			.total_amount,
		1
	);

	// Mixed-case branch must normalize to lowercase so selectSyncablePendings never stalls items.
	const mixedBranch = normalizePendingTransaction(
		{ branch: '  Samarinda ', type: 'pos_transaction', request: { total: 10_000 } },
		{ now }
	);
	assert.equal(mixedBranch.branch, 'samarinda');
	assert.equal(selectSyncablePendings([mixedBranch], { activeBranch: 'Samarinda' }).length, 1);
}

console.log('offline-pos-tests: all assertions passed');
