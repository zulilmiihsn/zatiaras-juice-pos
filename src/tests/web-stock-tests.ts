import type { DurableObjectTransaction } from '@cloudflare/workers-types';
import { assertRecipeAvailable } from '../lib/server/kiosk/webStockHolds';
import {
	applyKioskIngredientMovement,
	reservedStockBalances,
	reserveKioskInventory
} from '../lib/server/kiosk/kioskInventory';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DurableObjectStorage } from '@cloudflare/workers-types';
import { getWebStockAvailability } from '../lib/services/stockAlertService';
import { checkCoordinatorStock } from '../lib/server/webOrders/stockCheck';
import { POST } from '../routes/api/public/web-orders/stock/+server';
import { KIOSK_RECONCILIATION_PENDING } from '../lib/server/kiosk/kioskProjectionQueue';

const juice = (productId: string, qty = 1, addOnIds: string[] = [], portion = 'reguler') => ({
	productId,
	qty,
	unitPrice: 20000,
	addOnIds,
	portion
});
function fixture() {
	const data = new Map<string, unknown>([
		['inventory:mode', 'tracked'],
		['inventory:ingredient:fruit', 100],
		['inventory:ingredient:jelly', 10],
		['inventory:extra:j', { id: 'j', usage: { ingredientId: 'jelly', amount: 10 } }],
		['inventory:extra:f', { id: 'f', usage: { ingredientId: 'fruit', amount: 1 } }]
	]);
	for (const id of ['a', 'b'])
		data.set('inventory:product:' + id, {
			id,
			remaining: null,
			recipe: [
				{ ingredientId: 'fruit', amount: 100, porsi: 'reguler' },
				{ ingredientId: 'fruit', amount: 150, porsi: 'jumbo' }
			]
		});
	const tx = {
		get: async (key: string) => data.get(key),
		put: async (key: string, value: unknown) => {
			data.set(key, structuredClone(value));
		},
		delete: async (key: string) => data.delete(key)
	};
	const storage = {
		transaction: (run: (tx: unknown) => unknown) => run(tx)
	} as unknown as DurableObjectStorage;
	const check = async (items: unknown, held: unknown = []) =>
		checkCoordinatorStock(storage, { items, held });
	return {
		data,
		check,
		tx: tx as unknown as DurableObjectTransaction,
		stock: (raw: unknown) => checkCoordinatorStock(storage, raw)
	};
}
test('stok satu keranjang memakai saldo bersama tanpa menulis untuk reservasi', async () => {
	const { data, check } = fixture();
	data.set('inventory:product:unit', { id: 'unit', remaining: 2, recipe: null });
	const fits = async (lines: unknown) => {
		const res = await check(lines);
		assert.equal(res.status, 200);
		return (await res.json()).available;
	};
	assert.equal(await fits([juice('a')]), true);
	assert.equal(await fits([juice('a'), juice('b')]), false);
	assert.equal(await fits([juice('a', 1, ['f'])]), false);
	assert.equal(await fits([juice('a', 1, [], 'jumbo')]), false);
	assert.equal(await fits([juice('a')]), true);
	data.set('inventory:ingredient:fruit', 250);
	assert.equal(await fits([juice('a'), juice('b', 1, [], 'jumbo')]), true);
	assert.equal(await fits([juice('b', 2, ['j'])]), false);
	assert.equal(await fits([juice('b', 1, ['j'])]), true);
	assert.equal(await fits([juice('absent')]), false);
	assert.equal(await fits([juice('b', 1, ['unknown'])]), false);
	assert.equal(data.get('inventory:ingredient:fruit'), 250);
	data.set('inventory:mode', 'ignored');
	assert.equal(await fits([juice('b', 2, ['j'])]), true);
	data.set(KIOSK_RECONCILIATION_PENDING, {});
	assert.equal((await check([juice('a')])).status, 503);
});
test('pesanan web terbuka memegang stok tanpa menutup produk lain', async () => {
	const { data, check } = fixture();
	const fits = async (items: unknown, held: unknown) =>
		(await (await check(items, held)).json()).available;
	data.set('inventory:product:unit', { id: 'unit', remaining: 2, recipe: null });
	assert.equal(await fits([juice('b')], []), true);
	assert.equal(await fits([juice('b')], [[juice('a')]]), false);
	assert.equal(await fits([juice('unit')], [[juice('unit')]]), true);
	assert.equal(await fits([juice('unit')], [[juice('unit')], [juice('unit')]]), false);
	// Pesanan lama yang sudah tidak terpenuhi atau produknya dihapus tidak memblokir pembeli baru.
	assert.equal(await fits([juice('unit')], [[juice('a', 9)], [juice('absent')]]), true);
	assert.equal(await fits([juice('a')], [[juice('a', 9)]]), true);
	assert.equal(data.get('inventory:ingredient:fruit'), 100);
	assert.equal((data.get('inventory:product:unit') as { remaining: number }).remaining, 2);
	for (const held of [undefined, 'x', [[]], Array(101).fill([juice('a')])])
		assert.equal((await check([juice('a')], held ?? null)).status, 400);
});
test('batas stok unit dan bahan konsisten ketika konfigurasi tidak lengkap', () => {
	const p = { id: 'p', lacak_bahan: true };
	const ing = [{ id: 'a', nama: 'A', stok_saat_ini: 0 }];
	const recipes = [{ produk_id: 'p', bahan_id: 'a', jumlah_per_item: 10 }];
	assert.equal(getWebStockAvailability(p, ing, []).availableStock, 0);
	assert.equal(
		getWebStockAvailability({ ...p, lacak_stok: true, stok: 10 }, ing, recipes).availableStock,
		0
	);
	ing[0].stok_saat_ini = 50;
	assert.equal(
		getWebStockAvailability({ ...p, lacak_stok: true, stok: 2 }, ing, recipes).availableStock,
		2
	);
	assert.equal(getWebStockAvailability({ ...p, lacak_bahan: false }, [], []).availableStock, null);
});
test('tolak baris rusak, permintaan tanpa bearer, dan outlet di luar cabang', async () => {
	const { check } = fixture();
	for (const bad of [
		[],
		[juice('a', 0)],
		[juice('b', 1, ['x', 'x'])],
		[{ customName: 'kopi', qty: 1, unitPrice: 5000, portion: 'reguler', addOnIds: [] }]
	]) {
		assert.equal((await check(bad)).status, 400);
	}
	const token = 'unit-test-token-only-for-stock';
	const held = Array(100).fill(Array(20).fill(juice(crypto.randomUUID())));
	const call = (auth: string, outlet: string) => {
		const url = new URL('https://pos.test/api/public/web-orders/stock?outlet=' + outlet);
		return POST({
			request: new Request(url, {
				method: 'POST',
				headers: { authorization: auth },
				body: JSON.stringify({ items: [juice('a')], held })
			}),
			url,
			platform: { env: { BRANCH_ACCOUNT_IDENTITY: 'samarinda', WEB_ORDERS_TOKEN: token } }
		} as never);
	};
	await assert.rejects(async () => call('', 'juanda'), { status: 401 });
	await assert.rejects(async () => call('Bearer ' + token, 'kutilang'), { status: 404 });
});

const makeHold = (orderId = 'ZT-ABC234') => ({
	orderId,
	token: crypto.randomUUID(),
	expiresAt: Date.now() + 30 * 60_000
});

test('QRIS menahan bahan bersama dan tambahan, dan hanya pesanan pemilik yang boleh memakainya', async () => {
	const { data, tx, stock } = fixture();
	data.set('inventory:product:unit', { id: 'unit', remaining: 2, recipe: null });
	const hold = makeHold();
	const request = { items: [juice('a', 1, ['j'])], held: [], heldIds: [], reservation: hold };
	const result = { available: true, reservedOrderId: hold.orderId };
	assert.deepEqual(await (await stock(request)).json(), result);
	assert.deepEqual(await (await stock(request)).json(), result);
	assert.equal((await stock({ ...request, reservation: makeHold() })).status, 409);
	assert.equal((await stock({ ...request, items: [juice('b')] })).status, 409);
	assert.equal((await stock({ release: makeHold() })).status, 409);
	const lines = [{ product_id: 'a', jumlah: 1, add_on_ids: ['j'] }];
	await assert.rejects(reserveKioskInventory(tx, [{ product_id: 'b', jumlah: 1 }]), {
		status: 409
	});
	await assert.rejects(
		reserveKioskInventory(tx, [{ product_id: 'unit', jumlah: 1, add_on_ids: ['j'] }]),
		{ status: 409 }
	);
	await assert.rejects(reserveKioskInventory(tx, lines, 'ZT-DEF234'), { status: 409 });
	await assert.rejects(reserveKioskInventory(tx, [{ product_id: 'a', jumlah: 1 }], hold.orderId), {
		status: 409
	});
	assert.equal(data.get('inventory:ingredient:fruit'), 100);
	assert.equal(data.get('inventory:ingredient:jelly'), 10);
	await reserveKioskInventory(tx, lines, hold.orderId);
	assert.equal(data.get('inventory:ingredient:fruit'), 0);
	assert.equal(data.get('inventory:ingredient:jelly'), 0);
	assert.deepEqual(data.get('inventory:web-holds'), []);
});

test('saldo unit yang tidak ditahan tetap dapat dijual, pesanan aktif tidak dihitung dua kali', async () => {
	const { data, tx, stock } = fixture();
	data.set('inventory:product:unit', { id: 'unit', remaining: 2, recipe: null });
	const hold = makeHold();
	const first = { items: [juice('unit')], held: [], heldIds: [], reservation: hold };
	assert.equal((await (await stock(first)).json()).available, true);
	const second = {
		...first,
		held: [first.items],
		heldIds: [hold.orderId],
		reservation: makeHold('ZT-DEF234')
	};
	assert.equal((await (await stock(second)).json()).available, true);
	const sale = [{ product_id: 'unit', jumlah: 1 }];
	await assert.rejects(reserveKioskInventory(tx, sale), { status: 409 });
	await stock({ release: hold });
	await stock({ release: hold });
	await reserveKioskInventory(tx, sale);
	await assert.rejects(reserveKioskInventory(tx, sale), { status: 409 });
	await reserveKioskInventory(tx, sale, second.reservation.orderId);
	assert.equal((data.get('inventory:product:unit') as { remaining: number }).remaining, 0);
});

test('tenggat QRIS mengembalikan stok ke kasir tanpa mengubah stok fisik saat memesan', async (t) => {
	const { data, tx, stock } = fixture();
	const requested = makeHold();
	t.mock.method(Date, 'now', () => requested.expiresAt - 1);
	const input = { items: [juice('a')], held: [], reservation: requested };
	assert.equal(
		(await stock({ ...input, reservation: { ...requested, expiresAt: Date.now() + 32 * 60_000 } }))
			.status,
		400
	);
	assert.equal((await stock(input)).status, 200);
	await assert.rejects(reserveKioskInventory(tx, [{ product_id: 'b', jumlah: 1 }]), {
		status: 409
	});
	t.mock.restoreAll();
	t.mock.method(Date, 'now', () => requested.expiresAt + 1);
	assert.equal((await stock(input)).status, 400);
	await reserveKioskInventory(tx, [{ product_id: 'b', jumlah: 1 }]);
	assert.equal(data.get('inventory:ingredient:fruit'), 0);
	assert.deepEqual(data.get('inventory:web-holds'), []);
});

test('saldo kasir, perubahan resep dan mutasi bahan menghormati reservasi aktif', async () => {
	const { tx, data, stock } = fixture();
	const reservation = makeHold();
	data.set('inventory:product:unit', { id: 'unit', remaining: 3, recipe: null });
	assert.equal(
		(await stock({ items: [juice('unit', 2), juice('a')], held: [], reservation })).status,
		200
	);
	const available = new Map(await reservedStockBalances(tx));
	assert.equal(available.get('inventory:product:unit'), 1);
	assert.equal(available.get('inventory:ingredient:fruit'), 0);
	await assert.rejects(assertRecipeAvailable(tx, 'a'), { status: 409 });
	await assertRecipeAvailable(tx, 'b');
	await assert.rejects(applyKioskIngredientMovement(tx, 'fruit', -1), { status: 409 });
	await applyKioskIngredientMovement(tx, 'fruit', 15);
	await applyKioskIngredientMovement(tx, 'fruit', -15);
	assert.equal((await stock({ release: reservation })).status, 200);
	assert.deepEqual(await reservedStockBalances(tx), []);
	await assertRecipeAvailable(tx, 'a');
	await applyKioskIngredientMovement(tx, 'fruit', -1);
	assert.equal(data.get('inventory:ingredient:fruit'), 99);
});
