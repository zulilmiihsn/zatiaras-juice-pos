import assert from 'node:assert/strict';
import { computeItemFinancials } from '../lib/server/checkout/financials';
import {
	PosPricingTokenError,
	signPosPricingToken,
	verifyPosPricingToken
} from '../lib/server/posPricingToken';
import type { AddOnRow, ProductRow } from '../lib/server/checkout/types';
import { cacheStore, catalogStore, pendingTransactionStore } from '../lib/utils/idbStores';
import type { CartItem } from '../lib/types/cart';
import { kioskPaymentLines } from '../lib/utils/kioskPaymentLines';

const env = {
	POS_PRICE_SIGNING_KEY: 'test-only-pos-price-signing-key-32-bytes-minimum',
	POS_PRICE_SIGNING_KEY_ID: 'v1'
} as App.Platform['env'];
const now = Date.parse('2026-07-04T00:00:00.000Z');

const token = await signPosPricingToken(env, {
	kind: 'catalog_product',
	branch: 'samarinda',
	data: { id: 'produk-1', nama: 'Jus Mangga', harga: 12_000 },
	ttlMs: 60_000,
	now
});
const verified = await verifyPosPricingToken<{
	id: string;
	nama: string;
	harga: number;
}>(env, token, {
	kind: 'catalog_product',
	branch: 'samarinda',
	now: now + 30_000
});
assert.equal(verified.data.harga, 12_000);
const rotatedEnv = {
	POS_PRICE_SIGNING_KEY: 'new-test-only-pos-price-signing-key-32-bytes-minimum',
	POS_PRICE_SIGNING_KEY_ID: 'v2',
	POS_PRICE_SIGNING_KEY_PREVIOUS: env.POS_PRICE_SIGNING_KEY,
	POS_PRICE_SIGNING_KEY_PREVIOUS_ID: 'v1'
} as App.Platform['env'];
const verifiedAfterRotation = await verifyPosPricingToken<{ harga: number }>(rotatedEnv, token, {
	kind: 'catalog_product',
	branch: 'samarinda',
	now: now + 30_000
});
assert.equal(verifiedAfterRotation.data.harga, 12_000);

await assert.rejects(
	() =>
		verifyPosPricingToken(env, `${token.slice(0, -1)}x`, {
			kind: 'catalog_product',
			branch: 'samarinda',
			now: now + 30_000
		}),
	(error: unknown) => error instanceof PosPricingTokenError && error.code === 'TOKEN_INVALID'
);
await assert.rejects(
	() =>
		verifyPosPricingToken(env, token, {
			kind: 'catalog_product',
			branch: 'balikpapan',
			now: now + 30_000
		}),
	(error: unknown) =>
		error instanceof PosPricingTokenError && error.code === 'TOKEN_BRANCH_MISMATCH'
);
await assert.rejects(
	() =>
		verifyPosPricingToken(env, token, {
			kind: 'catalog_product',
			branch: 'samarinda',
			now: now + 60_001
		}),
	(error: unknown) => error instanceof PosPricingTokenError && error.code === 'TOKEN_EXPIRED'
);

const product: ProductRow = {
	id: 'produk-1',
	nama: 'Nama DB',
	harga: 10_000,
	stok: 20,
	lacak_stok: false,
	lacak_bahan: false,
	is_active: true
};
const addOn: AddOnRow = {
	id: 'tambahan-1',
	nama: 'Tambahan DB',
	harga: 1_000,
	is_active: true
};
const pricedFromQuote = computeItemFinancials({
	input: {
		source: {
			product_id: product.id,
			jumlah: 2,
			add_on_ids: [addOn.id]
		},
		productId: product.id,
		addOnIds: [addOn.id],
		jumlah: 2,
		pricingSnapshot: {
			product_name: 'Jus Mangga',
			product_price: 12_000,
			addOns: [{ id: addOn.id, nama: 'Jelly', harga: 2_000 }]
		}
	},
	productsById: new Map([[product.id, product]]),
	addOnsById: new Map([[addOn.id, addOn]]),
	recipesByProduct: new Map(),
	stockTrackingAvailable: false,
	ingredientTrackingAvailable: false,
	inventoryApplication: 'apply',
	stockDeductions: new Map(),
	ingredientDeductions: new Map(),
	bukuKasId: 'kas-1',
	transactionId: 'trx-1'
});
assert.equal(pricedFromQuote.harga_dasar, 12_000);
assert.equal(pricedFromQuote.total_tambahan, 2_000);
assert.equal(pricedFromQuote.nominal, 28_000);

assert.notEqual(cacheStore, pendingTransactionStore);
assert.notEqual(catalogStore, pendingTransactionStore);

// Custom item pricing behavior test
const customPriced = computeItemFinancials({
	input: {
		source: {
			nama_kustom: 'Donat Kustom',
			custom_price: 5_000,
			jumlah: 3
		},
		productId: null,
		addOnIds: [],
		jumlah: 3
	},
	productsById: new Map(),
	addOnsById: new Map(),
	recipesByProduct: new Map(),
	stockTrackingAvailable: false,
	ingredientTrackingAvailable: false,
	inventoryApplication: 'apply',
	stockDeductions: new Map(),
	ingredientDeductions: new Map(),
	bukuKasId: 'kas-2',
	transactionId: 'trx-2'
});
assert.equal(customPriced.harga_dasar, 5_000);
assert.equal(customPriced.nominal, 15_000);
assert.equal(customPriced.product_name, 'Donat Kustom');

import {
	getProductStockAvailability,
	isProductOutOfStock,
	getProductAvailableStock
} from '../lib/services/stockAlertService';

// Test Stock Availability Logic
// 1. Direct unit stock tracking
const prodUnitEmpty = { id: 'p-1', nama: 'Kerupuk', lacak_stok: true, stok: 0 };
const prodUnitHasStock = { id: 'p-2', nama: 'Kerupuk Pedas', lacak_stok: 1, stok: 5 };
assert.equal(isProductOutOfStock(prodUnitEmpty), true);
assert.equal(getProductAvailableStock(prodUnitEmpty), 0);
assert.equal(isProductOutOfStock(prodUnitHasStock), false);
assert.equal(getProductAvailableStock(prodUnitHasStock), 5);

// 2. Recipe ingredient tracking
const prodJuice = { id: 'p-3', nama: 'Es Jeruk', lacak_bahan: true, stok: null };
const ingredientsEmpty = [{ id: 'ing-1', nama: 'Jeruk Segar', stok_saat_ini: 0 }];
const recipesJuice = [
	{ produk_id: 'p-3', bahan_id: 'ing-1', porsi: 'reguler', jumlah_per_item: 100 }
];
const availEmpty = getProductStockAvailability(
	prodJuice,
	'reguler',
	ingredientsEmpty,
	recipesJuice
);
assert.equal(availEmpty.isOutOfStock, true);
assert.equal(availEmpty.availableStock, 0);
assert.equal(availEmpty.limitingIngredientName, 'Jeruk Segar');

const ingredientsPartial = [
	{ id: 'ing-1', nama: 'Jeruk Segar', stok_saat_ini: 350 }, // 3 portions
	{ id: 'ing-2', nama: 'Gula Pasir', stok_saat_ini: 25 } // 1 portion (requires 20)
];
const recipesMulti = [
	{ produk_id: 'p-3', bahan_id: 'ing-1', porsi: 'reguler', jumlah_per_item: 100 },
	{ produk_id: 'p-3', bahan_id: 'ing-2', porsi: 'reguler', jumlah_per_item: 20 }
];
const availPartial = getProductStockAvailability(
	prodJuice,
	'reguler',
	ingredientsPartial,
	recipesMulti
);
assert.equal(availPartial.isOutOfStock, false);
assert.equal(availPartial.availableStock, 1);
assert.equal(availPartial.limitingIngredientName, 'Gula Pasir');

import { computeTransactionFingerprint } from '../lib/server/checkout/fingerprint';

// 3. Behavioral Idempotency Fingerprint Testing
const fpA1 = computeTransactionFingerprint({
	branch: 'samarinda',
	items: [{ product_id: 'p-1', jumlah: 2, custom_price: 10_000, porsi: 'reguler' }],
	totalAmount: 20_000,
	totalQty: 2,
	paymentMethod: 'tunai',
	customerName: 'Budi'
});

const fpA2 = computeTransactionFingerprint({
	branch: 'samarinda',
	items: [{ product_id: 'p-1', jumlah: 2, custom_price: 10_000, porsi: 'reguler' }],
	totalAmount: 20_000,
	totalQty: 2,
	paymentMethod: 'tunai',
	customerName: 'Budi'
});

// Deterministic hash
assert.equal(fpA1, fpA2);

// Same total (20k) but DIFFERENT product -> DIFFERENT fingerprint
const fpDiffProduct = computeTransactionFingerprint({
	branch: 'samarinda',
	items: [{ product_id: 'p-2', jumlah: 1, custom_price: 20_000, porsi: 'reguler' }],
	totalAmount: 20_000,
	totalQty: 1,
	paymentMethod: 'tunai',
	customerName: 'Budi'
});
assert.notEqual(fpA1, fpDiffProduct);

// Same product but DIFFERENT portion -> DIFFERENT fingerprint
const fpDiffPortion = computeTransactionFingerprint({
	branch: 'samarinda',
	items: [{ product_id: 'p-1', jumlah: 2, custom_price: 10_000, porsi: 'jumbo' }],
	totalAmount: 20_000,
	totalQty: 2,
	paymentMethod: 'tunai',
	customerName: 'Budi'
});
assert.notEqual(fpA1, fpDiffPortion);

// Same product but DIFFERENT payment method -> DIFFERENT fingerprint
const fpDiffPayment = computeTransactionFingerprint({
	branch: 'samarinda',
	items: [{ product_id: 'p-1', jumlah: 2, custom_price: 10_000, porsi: 'reguler' }],
	totalAmount: 20_000,
	totalQty: 2,
	paymentMethod: 'non-tunai',
	customerName: 'Budi'
});
assert.notEqual(fpA1, fpDiffPayment);

import { buildCheckoutStatements } from '../lib/server/checkout/statementBuilder';
import type { D1Database } from '@cloudflare/workers-types';

// 4. Statement Builder bahan_mutasi schema compliance
const mockDb = {
	prepare: (sql: string) => ({
		sql,
		bind: (...args: unknown[]) => ({ sql, args })
	})
};

const statements = buildCheckoutStatements({
	db: mockDb as unknown as D1Database,
	branch: 'samarinda',
	items: [],
	stockDeductions: new Map([['p-1', { nama: 'Kerupuk', jumlah: 1 }]]),
	ingredientDeductions: new Map([
		['b-1', { nama: 'Jeruk', jumlah: 50, satuan: 'gram', products: ['Jus Jeruk'] }]
	]),
	totalAmount: 10_000,
	totalQty: 1,
	totalHpp: 5_000,
	paymentMethod: 'tunai',
	customerName: 'Budi',
	salesDate: '2026-09-05',
	bukuKasId: 'bk-1',
	transactionId: 'tx-1',
	createdAt: '2026-09-05T10:00:00.000Z',
	idSesiToko: 'sesi-1',
	idempotencyKey: 'idemp-1',
	session: { userId: 'u-1', username: 'Kasir 1' },
	capabilities: {
		stockTrackingAvailable: true,
		ingredientTrackingAvailable: true,
		idempotencyAvailable: true,
		salesSummaryAvailable: false,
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

const statementRows = statements as unknown as Array<{ sql: string; args: unknown[] }>;
const mutasiStmt = statementRows.find((s) => s.sql.includes('INSERT INTO bahan_mutasi'));
assert.ok(mutasiStmt, 'bahan_mutasi insert statement must be generated');
assert.ok(mutasiStmt.sql.includes('referensi_id'), 'sql must include referensi_id column');
assert.ok(mutasiStmt.sql.includes('catatan'), 'sql must include catatan column');
assert.ok(mutasiStmt.sql.includes('dibuat_oleh'), 'sql must include dibuat_oleh column');
assert.ok(
	!mutasiStmt.sql.includes('keterangan'),
	'sql must NOT include non-existent keterangan column'
);
assert.ok(
	!mutasiStmt.sql.includes('username'),
	'sql must NOT include non-existent username column'
);
assert.ok(mutasiStmt.args.includes('tx-1'), 'binds must include transactionId as referensi_id');
assert.ok(mutasiStmt.args.includes('Kasir 1'), 'binds must include dibuat_oleh');
const productMutation = statementRows.find((s) => s.sql.includes('INSERT INTO produk_mutasi'));
assert.ok(productMutation, 'tracked checkout must insert product mutation');
assert.ok(productMutation.sql.includes('VALUES'), 'product mutation must use VALUES');
assert.equal(
	statementRows.some((s) => s.sql.includes('UPDATE produk SET stok')),
	false,
	'checkout must not update product stock directly'
);
assert.ok(
	statementRows[0].sql.includes('INSERT INTO buku_kas'),
	'policy-guarded header must be first statement'
);

const recipeProduct: ProductRow = {
	id: 'recipe-product',
	nama: 'Jus Resep',
	harga: 15_000,
	stok: 0,
	lacak_stok: false,
	lacak_bahan: true,
	is_active: true
};
const recipeAddOn: AddOnRow = {
	id: 'recipe-addon',
	nama: 'Jelly Resep',
	harga: 2_000,
	is_active: true,
	bahan_id: 'b-addon',
	jumlah_dasar_per_item: 5,
	bahan_biaya_per_satuan: 100
};
const costingInput = {
	input: {
		source: {
			product_id: recipeProduct.id,
			jumlah: 2,
			add_on_ids: [recipeAddOn.id]
		},
		productId: recipeProduct.id,
		addOnIds: [recipeAddOn.id],
		jumlah: 2
	},
	addOnsById: new Map([[recipeAddOn.id, recipeAddOn]]),
	productsById: new Map([[recipeProduct.id, recipeProduct]]),
	recipesByProduct: new Map([
		[
			recipeProduct.id,
			[
				{
					produk_id: recipeProduct.id,
					bahan_id: 'b-recipe',
					bahan_name: 'Jeruk',
					satuan: 'gram',
					porsi: 'reguler',
					jumlah_per_item: 10,
					biaya_per_satuan: 200
				}
			]
		]
	]),
	stockTrackingAvailable: true,
	ingredientTrackingAvailable: true,
	bukuKasId: 'bk-cost',
	transactionId: 'tx-cost'
};
const trackedIngredients = new Map();
const trackedCost = computeItemFinancials({
	...costingInput,
	inventoryApplication: 'apply',
	stockDeductions: new Map(),
	ingredientDeductions: trackedIngredients
});
const ignoredIngredients = new Map();
const ignoredCost = computeItemFinancials({
	...costingInput,
	inventoryApplication: 'skip_policy_ignored',
	stockDeductions: new Map(),
	ingredientDeductions: ignoredIngredients
});
assert.equal(ignoredCost.nominal_hpp, trackedCost.nominal_hpp);
assert.equal(ignoredCost.snapshot_hpp, trackedCost.snapshot_hpp);
assert.ok(trackedIngredients.size > 0);
assert.equal(ignoredIngredients.size, 0, 'ignored policy must retain costing without deductions');

{
	const jelly = { id: '2', nama: 'Jelly', harga: 2_000 };
	const draft: CartItem = {
		product: { id: 1, nama: 'Jus Mangga', tipe: 'minuman', harga: 10_000, harga_jumbo: 18_000 },
		addOns: [{ ...jelly, id: 2 }],
		jumlah: 2,
		gula: 'normal',
		es: 'normal',
		catatan: ''
	};
	const active = {
		id: '1',
		nama: 'Jus Mangga',
		tipe: 'minuman' as const,
		harga: 15_000,
		hargaJumbo: 18_000,
		gambar: undefined,
		deskripsi: undefined,
		category: null,
		addOns: [jelly]
	};
	const regular = { ...draft, product: { ...draft.product, harga: active.harga } };
	const jumbo = { ...draft, porsi: 'jumbo' as const };
	const lines = kioskPaymentLines([regular, jumbo], [active]);
	assert.deepEqual(
		lines.map((line) => line.unitPrice),
		[17_000, 20_000]
	);
	assert.deepEqual(lines[0].addOnIds, ['2']);
	assert.throws(() => kioskPaymentLines([regular, draft], [active]), /Harga .* berubah/);
	assert.equal(draft.product.harga, 10_000, 'a restored cart must not be silently repriced');
	assert.throws(() => kioskPaymentLines([regular], []), /tidak tersedia/);
	assert.throws(
		() => kioskPaymentLines([jumbo], [{ ...active, hargaJumbo: null }]),
		/tidak tersedia/
	);
	assert.throws(
		() => kioskPaymentLines([jumbo], [{ ...active, hargaJumbo: 19_000 }]),
		/Harga .* berubah/
	);
	const otherProductOnly = [
		{ ...active, addOns: [] },
		{ ...active, id: 'other' }
	];
	assert.throws(() => kioskPaymentLines([regular], otherProductOnly), /Tambahan .* tidak tersedia/);
	const pricierJelly = { ...active, addOns: [{ ...jelly, harga: 3_000 }] };
	assert.throws(() => kioskPaymentLines([regular], [pricierJelly]), /Harga tambahan .* berubah/);
	assert.throws(
		() => kioskPaymentLines([regular], [{ ...pricierJelly, harga: 14_000 }]),
		/Harga .* berubah/,
		'offsetting price changes still require confirmation'
	);
}

console.log('pos-integrity-tests: all assertions passed');
