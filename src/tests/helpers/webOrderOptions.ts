import assert from 'node:assert/strict';
import type { D1Database } from '@cloudflare/workers-types';
import { KIOSK_CATALOG_KEY } from '../../lib/server/kiosk/kioskCatalog';
import type { CoordinatedSaleRecord } from '../../lib/server/checkout/coordinatedSale';
import { signPosPricingToken } from '../../lib/server/posPricingToken';
import { fetchWebOrderQueue, parseWebOrder } from '../../lib/server/webOrders/client';
import { webKey } from '../../lib/server/webOrders/mapping';
import { loadPublicMenu } from '../../lib/server/webOrders/publicMenu';

const jelly = { id: 'web-jelly', name: 'Jelly', price: 2000 };
const milk = { id: 'web-milk', name: 'Susu', price: 1000 };
const assigned = [jelly.id, milk.id, 'web-inactive', 'web-foreign'];
const jumbo = {
	menuItemId: 'juice',
	posProductId: 'p-options',
	size: 'JUMBO',
	qty: 2,
	unitPrice: 23000,
	note: 'Susu terpisah',
	addOns: [milk, jelly]
};
const regular = {
	menuItemId: 'juice',
	posProductId: 'p-options',
	qty: 1,
	unitPrice: 15000,
	note: 'Tanpa sedotan'
};
const order = {
	id: 'ZT-OPT222',
	outletId: 'juanda',
	name: 'Nadia',
	createdAt: 1,
	state: 'AWAITING_CASHIER',
	total: 61000,
	payTotal: 61037,
	uniqueCode: 37,
	pickupNote: 'jam 3',
	note: 'Bawa tas',
	items: [jumbo, regular]
};
const combined = 'Susu terpisah · Ambil: jam 3 · Bawa tas';

export async function checkWebContacts() {
	const whatsapp = '6281234567890';
	const active = await fetchWebOrderQueue(
		{ baseUrl: 'https://shop.test', token: 'fixture-for-local-web-contact-test' },
		'juanda',
		async () =>
			Response.json({
				outletId: 'juanda',
				orders: [],
				contacts: [
					{ id: 'ZT-ABC234', outletId: 'juanda', whatsapp },
					{ id: 'ZT-ABC235', outletId: 'kutilang', whatsapp },
					{ id: 'ZT-ABC236', outletId: 'juanda', whatsapp: 'invalid' }
				]
			})
	);
	assert.deepEqual(active.contacts, { 'ZT-ABC234': whatsapp });
}

export function checkWebItemParser() {
	assert.deepEqual(parseWebOrder(order)?.items[0].addOns, [milk, jelly]);
	const maxNote = 'x'.repeat(120);
	const maxAddOns = Array.from({ length: 10 }, (_, i) => ({ ...milk, id: String(i) }));
	assert.deepEqual(
		parseWebOrder({ ...order, items: [{ ...regular, note: maxNote, addOns: maxAddOns }] })?.items[0]
			.addOns,
		maxAddOns
	);
	for (const addOns of [
		null,
		{},
		[null],
		[milk, milk],
		[{ ...milk, id: ' ' }],
		[{ ...jelly, id: ' web-jelly' }],
		[{ ...milk, id: 'x'.repeat(129) }],
		[{ ...milk, price: -1 }],
		[{ ...milk, price: 2.5 }],
		[{ ...jelly, price: '2000' }],
		[{ ...jelly, name: ' ' }],
		[{ ...jelly, quantity: 2 }],
		Array.from({ length: 11 }, (_, i) => ({ ...jelly, id: String(i) }))
	])
		assert.equal(parseWebOrder({ ...order, items: [jumbo, { ...regular, addOns }] }), null);
	for (const change of [
		{ note: 'x'.repeat(121) },
		{ note: 42 },
		{ note: null },
		{ qty: '1' },
		{ unitPrice: 1.5 },
		{ size: 'LARGE' },
		{ ice: 'ADD' }
	])
		assert.equal(parseWebOrder({ ...order, items: [jumbo, { ...regular, ...change }] }), null);
}

export async function seedWebOrderOptions(db: D1Database) {
	await db.batch([
		db
			.prepare(
				`INSERT INTO produk (id,cabang_id,nama,harga,harga_jumbo,lacak_stok,lacak_bahan,is_active,ekstra_ids)
			VALUES ('p-options','samarinda','Jus Apel',15000,20000,0,0,1,?)`
			)
			.bind(JSON.stringify(assigned)),
		db.prepare(`INSERT INTO bahan (id,cabang_id,nama,satuan,stok_saat_ini,biaya_per_satuan,is_active)
			VALUES ('web-stock','samarinda','Jelly','gram',10,10,1)`),
		db.prepare(`INSERT INTO tambahan (id,cabang_id,nama,harga,is_active) VALUES
			('web-milk','samarinda','Susu',1000,1), ('web-other','samarinda','Jelly',2000,1),
			('web-inactive','samarinda','Jelly',2000,0), ('web-foreign','berau','Jelly',2000,1)`),
		db.prepare(`INSERT INTO tambahan (id,cabang_id,nama,harga,is_active,bahan_id,jumlah_bahan,jumlah_dasar_per_item)
			VALUES ('web-jelly','samarinda','Jelly',2000,1,'web-stock',5,5)`)
	]);
}

export async function checkWebOrderOptions(
	id: string,
	accept: (value: Record<string, unknown>) => Promise<unknown>
) {
	const valid = { ...order, id };
	for (const addOn of [
		{ ...jelly, id: 'web-other' },
		{ ...jelly, id: 'web-inactive' },
		{ ...jelly, id: 'web-foreign' },
		{ ...jelly, price: 2001 },
		{ ...jelly, name: 'Madu' }
	]) {
		await assert.rejects(
			accept({ ...valid, items: [{ ...jumbo, addOns: [milk, addOn] }, regular] }),
			{ status: 409 }
		);
	}
	// Both lines are wrong, but the sum still matches the order.
	await assert.rejects(
		accept({
			...valid,
			items: [
				{ ...jumbo, unitPrice: 22000 },
				{ ...regular, unitPrice: 17000 }
			]
		}),
		{ status: 409 }
	);
	await assert.rejects(accept({ ...valid, note: 'x'.repeat(150) }), { status: 422 });
	await accept(valid);
	await accept(valid);
	// A second order must not spend the same ten grams.
	await assert.rejects(accept({ ...valid, id: id.replace('222', '333') }), { status: 409 });
}

export async function checkWebOptionsD1(db: D1Database) {
	const { results } = await db
		.prepare(
			`SELECT jumlah,harga,total_tambahan,catatan,snapshot_tambahan
		FROM transaksi_kasir WHERE buku_kas_id IN
		(SELECT id FROM buku_kas WHERE idempotency_key = ?) ORDER BY jumlah DESC`
		)
		.bind(webKey(order.id))
		.all<{
			jumlah: number;
			harga: number;
			total_tambahan: number;
			catatan: string;
			snapshot_tambahan: string;
		}>();
	assert.equal(results.length, 2);
	assert.equal(results[0].catatan, combined);
	assert.equal(results[0].harga, jumbo.unitPrice);
	assert.equal(results[0].total_tambahan, 3000);
	assert.deepEqual(JSON.parse(results[0].snapshot_tambahan), [
		{ id: milk.id, nama: milk.name, harga: milk.price },
		{ id: jelly.id, nama: jelly.name, harga: jelly.price }
	]);
	assert.equal(results[1].catatan, regular.note);
	assert.equal(
		await db
			.prepare("SELECT stok_saat_ini FROM bahan WHERE id = 'web-stock'")
			.first('stok_saat_ini'),
		0
	);
	await checkIngredientAvailability(db);
}

/** Bahan resep yang tidak cukup menutup menu dan tambahan di situs pesan, lalu membukanya lagi. */
async function checkIngredientAvailability(db: D1Database) {
	const platform = { env: { DB_SAMARINDA_GROUP: db } } as unknown as App.Platform;
	const find = async (id: string) =>
		(await loadPublicMenu(platform, 'juanda')).items.find((item) => item.id === id);
	const stock = (amount: number) =>
		db.prepare("UPDATE bahan SET stok_saat_ini = ? WHERE id = 'web-stock'").bind(amount).run();
	// Jelly sudah habis dipakai pesanan di atas: tambahannya hilang, menunya tetap dijual.
	assert.deepEqual((await find('p-options'))?.addOns, [milk]);
	assert.equal((await find('p-options'))?.available, true);
	await db.batch([
		db.prepare(`INSERT INTO produk (id,cabang_id,nama,harga,harga_jumbo,lacak_stok,lacak_bahan,is_active)
			VALUES ('p-resep','samarinda','Jus Resep',15000,20000,0,1,1),
			       ('p-resep-reg','samarinda','Jus Resep Reguler',15000,NULL,0,1,1)`),
		db.prepare(`INSERT INTO resep_produk (id,cabang_id,produk_id,bahan_id,porsi,jumlah_per_item,jumlah_dasar_per_item)
			VALUES ('r-reg','samarinda','p-resep','web-stock','reguler',4,4),
			       ('r-jumbo','samarinda','p-resep','web-stock','jumbo',6,6),
			       ('r-only','samarinda','p-resep-reg','web-stock','reguler',4,4)`)
	]);
	for (const [amount, qty, regularQty] of [
		[0, 0, 0],
		[5, 0, 1],
		[13, 2, 3]
	]) {
		await stock(amount);
		const both = await find('p-resep');
		const regularOnly = await find('p-resep-reg');
		assert.deepEqual([both?.availableQty, both?.available], [qty, qty > 0]);
		assert.deepEqual(
			[regularOnly?.availableQty, regularOnly?.available],
			[regularQty, regularQty > 0]
		);
	}
	assert.deepEqual((await find('p-options'))?.addOns, [jelly, milk]);
	await stock(0);
}

export async function seedKioskOptions(
	env: App.Platform['env'],
	map: Map<string, unknown>,
	now: number
) {
	const data = { id: 'p-options', nama: 'Jus Apel', harga: 15000, harga_jumbo: 20000 };
	const productToken = await signPosPricingToken(env, {
		kind: 'catalog_product',
		branch: 'samarinda',
		data,
		ttlMs: 3600_000,
		now
	});
	const addOns = await Promise.all(
		[jelly, milk, { ...jelly, id: 'web-other' }, { ...jelly, id: 'web-inactive' }].map(
			async ({ id, name, price }) => {
				const extra = { id, nama: name, harga: price };
				const token = await signPosPricingToken(env, {
					kind: 'catalog_add_on',
					branch: 'samarinda',
					data: extra,
					ttlMs: 3600_000,
					now
				});
				return { ...extra, is_active: id !== 'web-inactive', price_token: token };
			}
		)
	);
	map.set(KIOSK_CATALOG_KEY, {
		...(map.get(KIOSK_CATALOG_KEY) as object),
		products: [{ ...data, is_active: true, price_token: productToken, ekstra_ids: assigned }],
		addOns
	});
	map.set('inventory:mode', 'tracked');
	map.set('inventory:product:p-options', { id: 'p-options', remaining: 10, recipe: null });
	map.set('inventory:ingredient:web-stock', 10);
	map.set('inventory:extra:web-jelly', {
		id: jelly.id,
		usage: { ingredientId: 'web-stock', amount: 5 }
	});
	map.set('inventory:extra:web-milk', { id: milk.id, usage: null });
	return () => {
		const sale = map.get('sale:request:web:ZT-KOP222') as CoordinatedSaleRecord;
		assert.equal(sale.receipt.total_amount, 61000);
		assert.deepEqual(sale.request.items[0].add_on_ids, [milk.id, jelly.id]);
		assert.deepEqual(sale.request.items[0].add_on_price_tokens, [
			addOns[1].price_token,
			addOns[0].price_token
		]);
		assert.equal(sale.request.items[0].catatan, combined);
		assert.equal(sale.request.items[1].catatan, regular.note);
		assert.equal(map.get('inventory:ingredient:web-stock'), 0);
	};
}
