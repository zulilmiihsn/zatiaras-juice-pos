import assert from 'node:assert/strict';
import { branchContext } from '../../lib/server/branchResolver';
import { writeStockPolicy } from '../../lib/server/stock/stockPolicy';
import { executeCheckout } from '../../lib/server/checkout/checkoutUseCase';
import { signPosPricingToken } from '../../lib/server/posPricingToken';
import type { D1Database } from '@cloudflare/workers-types';
import {
	createStockReconciliation,
	updateStockReconciliationCounts
} from '../../lib/server/stock/stockReconciliation';
import { finalizeStockReconciliation } from '../../lib/server/stock/stockReconciliationFinalize';
import { actor } from './stockPolicyFixture';

export async function checkStockPolicyCheckout(checkoutDb: D1Database, useSharedWorkerd: boolean) {
	if (useSharedWorkerd) {
		await checkoutDb.batch([
			checkoutDb.prepare('DELETE FROM stock_policy_transitions'),
			checkoutDb.prepare('DELETE FROM stock_policy')
		]);
	}
	await checkoutDb
		.prepare(
			`INSERT INTO produk (id, cabang_id, nama, harga, stok, lacak_stok, lacak_bahan, is_active)
				 VALUES
					('checkout-product', 'samarinda', 'Produk Checkout', 10000, 2, 1, 0, 1),
					('ignored-product', 'samarinda', 'Produk Ignored', 12000, 0, 1, 0, 1),
					('last-product', 'samarinda', 'Produk Terakhir', 8000, 1, 1, 0, 1),
					('race-product', 'samarinda', 'Produk Race', 9000, 1, 1, 0, 1),
					('recipe-product', 'samarinda', 'Produk Resep', 15000, 0, 0, 1, 1)`
		)
		.run();
	await checkoutDb.batch([
		checkoutDb.prepare(
			`INSERT INTO bahan (
					id, cabang_id, nama, satuan, stok_saat_ini, biaya_per_satuan, is_active
				) VALUES
					('recipe-ingredient', 'samarinda', 'Jeruk', 'gram', 100, 200, 1),
					('addon-ingredient', 'samarinda', 'Jelly', 'gram', 100, 100, 1)`
		),
		checkoutDb.prepare(
			`INSERT INTO resep_produk (
					id, cabang_id, produk_id, bahan_id, porsi, jumlah_per_item, jumlah_dasar_per_item
				) VALUES ('recipe-row', 'samarinda', 'recipe-product', 'recipe-ingredient', 'reguler', 10, 10)`
		),
		checkoutDb.prepare(
			`INSERT INTO tambahan (
					id, cabang_id, nama, harga, bahan_id, jumlah_bahan, jumlah_dasar_per_item, is_active
				) VALUES ('recipe-addon', 'samarinda', 'Jelly', 2000, 'addon-ingredient', 5, 5, 1)`
		)
	]);

	const checkoutEnv = {
		DB_SAMARINDA_GROUP: checkoutDb,
		DB_BALIKPAPAN_GROUP: checkoutDb,
		POS_PRICE_SIGNING_KEY: 'stock-policy-checkout-test-key-32-bytes-minimum',
		POS_PRICE_SIGNING_KEY_ID: 'test'
	} as App.Platform['env'];
	const checkoutPlatform = { env: checkoutEnv } as App.Platform;
	const checkoutSession = { userId: 'owner-checkout', username: 'owner', role: 'pemilik' };

	async function checkoutProduct(
		productId: string,
		price: number,
		key: string,
		database: D1Database = checkoutDb,
		platform: App.Platform = checkoutPlatform,
		addOns: Array<{ id: string; nama: string; harga: number }> = []
	) {
		const source = {
			product_id: productId,
			jumlah: 1,
			add_on_ids: addOns.map((item) => item.id)
		};
		const totalPrice = price + addOns.reduce((sum, item) => sum + item.harga, 0);
		const quoteToken = await signPosPricingToken(checkoutEnv, {
			kind: 'checkout_quote',
			branch: 'samarinda',
			data: {
				items: [
					{
						source,
						product_name: productId,
						product_price: price,
						add_ons: addOns,
						line_total: totalPrice
					}
				],
				total_amount: totalPrice,
				total_qty: 1
			},
			ttlMs: 60_000
		});
		return executeCheckout({
			db: database,
			branch: branchContext('samarinda'),
			session: checkoutSession,
			platform,
			rawBody: {
				idempotency_key: key,
				metode_bayar: 'tunai',
				cash_received: totalPrice,
				items: [source],
				quote_token: quoteToken
			}
		});
	}

	const trackedSale = await checkoutProduct('checkout-product', 10_000, 'tracked-checkout-1');
	assert.equal(
		await checkoutDb
			.prepare("SELECT stok FROM produk WHERE id = 'checkout-product'")
			.first<number>('stok'),
		1
	);
	assert.equal(
		await checkoutDb
			.prepare("SELECT COUNT(*) AS n FROM produk_mutasi WHERE referensi_id = ? AND sumber = 'pos'")
			.bind(trackedSale.data.transaction_id)
			.first<number>('n'),
		1
	);

	await writeStockPolicy(checkoutDb, branchContext('samarinda'), {
		expectedRevision: 0,
		mode: 'ignored',
		actor,
		now: '2026-09-24T05:00:00.000Z'
	});
	const retry = await checkoutProduct('checkout-product', 10_000, 'tracked-checkout-1');
	assert.equal(retry.idempotent, true);
	assert.equal(retry.data.transaction_id, trackedSale.data.transaction_id);
	assert.equal(
		await checkoutDb
			.prepare("SELECT stok FROM produk WHERE id = 'checkout-product'")
			.first<number>('stok'),
		1
	);

	const ignoredSale = await checkoutProduct('ignored-product', 12_000, 'ignored-checkout-1');
	assert.equal(
		await checkoutDb
			.prepare("SELECT stok FROM produk WHERE id = 'ignored-product'")
			.first<number>('stok'),
		0
	);
	const ignoredRecipe = await checkoutProduct(
		'recipe-product',
		15_000,
		'ignored-recipe-1',
		checkoutDb,
		checkoutPlatform,
		[{ id: 'recipe-addon', nama: 'Jelly', harga: 2_000 }]
	);
	const ignoredRecipeRow = await checkoutDb
		.prepare(
			`SELECT nominal_hpp, snapshot_hpp FROM transaksi_kasir
				 WHERE cabang_id = ? AND transaction_id = ?`
		)
		.bind('samarinda', ignoredRecipe.data.transaction_id)
		.first<{ nominal_hpp: number; snapshot_hpp: string }>();
	assert.equal(ignoredRecipeRow?.nominal_hpp, 2_500);
	assert.ok(ignoredRecipeRow?.snapshot_hpp);
	assert.equal(
		await checkoutDb
			.prepare('SELECT COUNT(*) AS n FROM bahan_mutasi WHERE cabang_id = ? AND referensi_id = ?')
			.bind('samarinda', ignoredRecipe.data.transaction_id)
			.first<number>('n'),
		0
	);
	assert.equal(
		await checkoutDb
			.prepare("SELECT stok_saat_ini FROM bahan WHERE id = 'recipe-ingredient'")
			.first<number>('stok_saat_ini'),
		100
	);
	assert.equal(
		await checkoutDb
			.prepare('SELECT COUNT(*) AS n FROM produk_mutasi WHERE referensi_id = ?')
			.bind(ignoredSale.data.transaction_id)
			.first<number>('n'),
		0
	);

	const checkoutReconciliation = await createStockReconciliation(
		checkoutDb,
		branchContext('samarinda'),
		{ userId: 'owner-checkout', role: 'pemilik' },
		'2026-09-24T05:30:00.000Z'
	);
	await updateStockReconciliationCounts(
		checkoutDb,
		branchContext('samarinda'),
		checkoutReconciliation.id,
		{ userId: 'owner-checkout', role: 'pemilik' },
		checkoutReconciliation.items.map((item) => ({
			entityType: item.entity_type,
			entityId: item.entity_id,
			countedQuantity:
				item.entity_type === 'bahan'
					? 100
					: item.entity_id === 'checkout-product'
						? 1
						: item.entity_id === 'last-product' || item.entity_id === 'race-product'
							? 1
							: 0
		}))
	);
	await finalizeStockReconciliation(
		checkoutDb,
		branchContext('samarinda'),
		checkoutReconciliation.id,
		1,
		{ userId: 'owner-checkout', role: 'pemilik' },
		'2026-09-24T06:00:00.000Z'
	);
	const trackedRecipe = await checkoutProduct(
		'recipe-product',
		15_000,
		'tracked-recipe-1',
		checkoutDb,
		checkoutPlatform,
		[{ id: 'recipe-addon', nama: 'Jelly', harga: 2_000 }]
	);
	const trackedRecipeRow = await checkoutDb
		.prepare(
			`SELECT nominal_hpp, snapshot_hpp FROM transaksi_kasir
				 WHERE cabang_id = ? AND transaction_id = ?`
		)
		.bind('samarinda', trackedRecipe.data.transaction_id)
		.first<{ nominal_hpp: number; snapshot_hpp: string }>();
	assert.equal(trackedRecipeRow?.nominal_hpp, ignoredRecipeRow?.nominal_hpp);
	assert.equal(trackedRecipeRow?.snapshot_hpp, ignoredRecipeRow?.snapshot_hpp);
	assert.equal(
		await checkoutDb
			.prepare('SELECT COUNT(*) AS n FROM bahan_mutasi WHERE cabang_id = ? AND referensi_id = ?')
			.bind('samarinda', trackedRecipe.data.transaction_id)
			.first<number>('n'),
		2
	);

	return { checkoutPlatform, checkoutProduct, trackedSale, ignoredSale };
}
