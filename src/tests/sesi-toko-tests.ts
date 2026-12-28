import { readProductionPage, finishProduction } from '../lib/server/kiosk/kioskProduction';
import {
	acknowledgeKioskProjection,
	enqueueKioskProjection,
	peekKioskProjection
} from '../lib/server/kiosk/kioskProjectionQueue';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/d1';
import bcrypt from 'bcryptjs';
import { insertSesiTokoRows } from '../lib/server/services/sesiTokoService';
import {
	GET as getSession,
	PATCH as closeSessionPatch,
	POST as openSessionPost,
	PUT as resetShiftPinPut
} from '../routes/api/sesi-toko/+server';
import { createTestD1 } from './helpers/testD1';

import { branchContext } from '../lib/server/branchResolver';
import { formatDateYmdWita } from '../lib/utils/dateTime';
import { readKioskOrderHandoff } from '../lib/server/kiosk/kioskOrderHandoff';
import { allocateNomorHarian } from '../lib/server/checkout/nomorHarian';
import { projectKioskEvent } from '../lib/server/kiosk/kioskD1Projection';
import {
	deleteProdukForBranch,
	getProdukListForBranch,
	insertProdukRowsForBranch,
	updateProdukForBranch
} from '../lib/server/services/catalogService';
import {
	saveProductAtomicForBranch,
	type SaveAtomicBody
} from '../lib/server/services/productAtomicService';
import {
	parseKioskCatalogCommand,
	projectKioskCatalog
} from '../lib/server/kiosk/kioskCatalogCommand';
import { signPosPricingToken } from '../lib/server/posPricingToken';
import { openCoordinatedShift } from '../lib/server/kiosk/coordinatedShift';

// Identitas akun sama, tetapi dua HP mengirim ID operasi berbeda.
const memory = new Map<string, unknown>();
const tx = {
	get: async <T>(key: string) => memory.get(key) as T | undefined,
	put: async <T>(key: string, value: T) => {
		memory.set(key, value);
	}
};
const firstOpen = { id: 'hp1', userId: 'kasir', openingCash: 100000, openedAt: 1000 };
assert.equal((await openCoordinatedShift(tx, firstOpen)).status, 'uninitialized');
memory.set('shift:active', null);
assert.equal((await openCoordinatedShift(tx, firstOpen)).status, 'opened');
assert.equal((await openCoordinatedShift(tx, { ...firstOpen, id: 'hp2' })).status, 'already-open');
assert.equal(
	(await openCoordinatedShift(tx, { ...firstOpen, id: 'hp2', openingCash: 20000 })).status,
	'conflict'
);
assert.equal((await openCoordinatedShift(tx, { ...firstOpen, openedAt: 2000 })).status, 'replayed');
assert.equal((await openCoordinatedShift(tx, { ...firstOpen, openingCash: 0 })).status, 'conflict');
assert.equal(memory.get('projection:tail'), 1, 'one event for the shared shift');
assert.ok(memory.has('shift:request:hp1') && memory.has('shift:request:hp2'));
memory.set('shift:active', null);
assert.equal((await openCoordinatedShift(tx, { ...firstOpen, id: 'hp2' })).status, 'replayed');
assert.equal(memory.get('shift:active'), null, 'a delayed replay cannot reopen the shop');

// Satu sesi aktif per cabang: buka atomik, kalah 409, retry stabil.

const { db, close } = await createTestD1();
const drizzleDb = drizzle(db);
const session = {
	id: 'session-pemilik-berau',
	userId: 'pemilik-1',
	username: 'pemilik',
	role: 'pemilik',
	branch: 'berau',
	createdAt: 0,
	expiresAt: Date.now() + 60_000,
	unlockedPages: [],
	unlockExpiresAt: 0
};

const openedIds: string[] = [];
const otherBranchIds: string[] = [];
const otherBranchId = `sesi-${randomUUID()}`;
const siblingBranchId = `sesi-${randomUUID()}`;
otherBranchIds.push(otherBranchId);

function openPayload(id: string, kasAwal: unknown = 50000) {
	return [{ id, kas_awal: kasAwal, waktu_buka: '2026-10-05T00:00:00.000Z', is_active: true }];
}

async function activeCount(branch = 'berau') {
	const row = (await db
		.prepare('SELECT COUNT(*) AS n FROM sesi_toko WHERE cabang_id = ? AND is_active = 1')
		.bind(branch)
		.first()) as { n?: number } | null;
	return Number(row?.n ?? 0);
}

function postEvent(branch: 'berau' | 'samarinda' | 'balikpapan', id: string) {
	return {
		request: new Request('https://test.invalid/api/sesi-toko', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ payload: openPayload(id) })
		}),
		locals: { authSession: { ...session, branch } },
		platform: { env: { DB_BERAU_GROUP: db, DB_SAMARINDA_GROUP: db } }
	};
}

function patchEvent(
	branch: 'berau' | 'samarinda' | 'balikpapan',
	id: string,
	payload: Record<string, unknown>
) {
	return {
		request: new Request('https://test.invalid/api/sesi-toko', {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ where: { id }, payload })
		}),
		locals: { authSession: { ...session, branch } },
		platform: { env: { DB_BERAU_GROUP: db, DB_SAMARINDA_GROUP: db } }
	};
}

function openViaPost(branch: 'berau' | 'samarinda' | 'balikpapan', id: string) {
	return openSessionPost(postEvent(branch, id) as unknown as Parameters<typeof openSessionPost>[0]);
}

function closeViaPatch(
	branch: 'berau' | 'samarinda' | 'balikpapan',
	id: string,
	payload: Record<string, unknown>
) {
	return closeSessionPatch(
		patchEvent(branch, id, payload) as unknown as Parameters<typeof closeSessionPatch>[0]
	);
}

async function expectStatus(run: () => unknown, status: number) {
	await assert.rejects(
		async () => run(),
		(error: { status?: number }) => error.status === status
	);
}

try {
	// Persiapan alih jalur hanya setelah cabang tutup. Marker tidak boleh mengubah shift lama.
	const pause = (branch: string) =>
		db.prepare('INSERT INTO kiosk_shift_cutover (cabang_id) VALUES (?)').bind(branch).run();
	await pause('berau');
	await assert.rejects(
		async () => openViaPost('berau', `cutover-${randomUUID()}`),
		/KIOS_CUTOVER_PAUSED/
	);
	assert.equal(await activeCount('berau'), 0);
	await db.prepare('DELETE FROM kiosk_shift_cutover WHERE cabang_id=?').bind('berau').run();

	const coordinatedId = randomUUID();
	const branch = branchContext('berau');
	const platform = { env: { DB_BERAU_GROUP: db, POS_PRICE_SIGNING_KEY: randomUUID() } };
	const openedAt = Date.now() - 10_000;
	const shift = { id: coordinatedId, userId: 'kasir', openingCash: 100000, openedAt };
	const opening = { sequence: 1, kind: 'shift-opened', record: { shift } } as const;
	await assert.rejects(() => projectKioskEvent(platform, branch, opening), /belum dialihkan/);
	const numberingDate = formatDateYmdWita(new Date(openedAt));
	await assert.rejects(() => readKioskOrderHandoff(db, branch, openedAt), /belum dapat dialihkan/);
	const legacyNumber = await allocateNomorHarian(db, branch, numberingDate);
	assert.equal(legacyNumber, 1);
	const productId = randomUUID();
	await db
		.prepare(
			`INSERT INTO produk(id,cabang_id,nama,harga,stok,lacak_stok,lacak_bahan,is_active)
		VALUES (?,'berau','Jus',10000,5,1,0,1)`
		)
		.bind(productId)
		.run();
	// Menu berbahan dan bahannya disiapkan sebelum fence; resep ikut lewat koordinator sesudahnya.
	const recipeProductId = randomUUID();
	await db
		.prepare(
			"INSERT INTO bahan(id,cabang_id,nama,satuan,stok_saat_ini,is_active) VALUES ('resep-bahan','berau','Mangga','gram',100,1)"
		)
		.run();
	await db
		.prepare(
			`INSERT INTO produk(id,cabang_id,nama,harga,stok,lacak_stok,lacak_bahan,is_active)
		VALUES (?,'berau','Jus Resep',10000,0,0,1,1)`
		)
		.bind(recipeProductId)
		.run();
	await db
		.prepare(
			"INSERT INTO resep_produk(id,cabang_id,produk_id,bahan_id,porsi,jumlah_per_item,jumlah_dasar_per_item) VALUES ('resep-lama','berau',?,'resep-bahan','reguler',10,10)"
		)
		.bind(recipeProductId)
		.run();
	await pause('berau');
	await assert.rejects(
		() =>
			db
				.prepare('UPDATE produk SET stok=99 WHERE cabang_id=? AND id=?')
				.bind(branch, productId)
				.run(),
		/KIOS_INVENTORY_FENCED/
	);
	await assert.rejects(
		() => allocateNomorHarian(db, branch, numberingDate),
		/Alokasi nomor harian gagal/
	);
	assert.deepEqual(await readKioskOrderHandoff(db, branch, openedAt), {
		date: numberingDate,
		lastNumber: legacyNumber
	});
	await projectKioskEvent(platform, branch, opening);
	await projectKioskEvent(platform, branch, opening);
	assert.equal(await activeCount('berau'), 1);

	const photo = '/api/upload?key=produk%2Fberau%2Fa00f-10.webp';
	const storedProduct = () =>
		db.prepare('SELECT * FROM produk WHERE cabang_id=? AND id=?').bind(branch, productId).first();
	const initialProduct = await storedProduct();
	const setPhoto = (path: string | null, extra = '') =>
		db
			.prepare(`UPDATE produk SET gambar=?${extra} WHERE cabang_id=? AND id=?`)
			.bind(path, branch, productId)
			.run();
	await setPhoto(photo);
	assert.deepEqual({ ...(await storedProduct()) }, { ...initialProduct, gambar: photo });
	for (const mutation of [
		', harga=1',
		', harga_jumbo=1',
		', stok=99',
		', is_active=0',
		', lacak_bahan=1',
		', lacak_stok=0',
		", nama='Baru'",
		", kategori_id='lain'",
		", updated_at='lain'"
	]) {
		await assert.rejects(() => setPhoto(null, mutation), /KIOS_INVENTORY_FENCED/);
	}
	for (const path of [
		'/api/upload?key=produk%2Fsamarinda%2Faabb.webp',
		'https://example.test/foto.webp',
		'/api/upload?key=produk%2Fberau%2Faabb.webp?x=1',
		'/api/upload?key=produk%2Fberau%2F..%2Faabb.webp'
	]) {
		await assert.rejects(() => setPhoto(path), /KIOS_INVENTORY_FENCED/);
	}
	assert.deepEqual({ ...(await storedProduct()) }, { ...initialProduct, gambar: photo });
	await setPhoto(null);
	assert.deepEqual({ ...(await storedProduct()) }, { ...initialProduct });

	await assert.rejects(
		async () =>
			closeViaPatch('berau', coordinatedId, {
				is_active: false,
				waktu_tutup: new Date(openedAt + 5000).toISOString()
			}),
		{ status: 409 }
	);
	const soldAt = openedAt + 2000;
	const priceToken = await signPosPricingToken(platform.env, {
		kind: 'catalog_product',
		branch,
		data: { id: productId, nama: 'Jus', harga: 10000 },
		now: openedAt,
		ttlMs: 60000
	});
	const saleId = randomUUID();
	const sale = {
		sequence: 2,
		kind: 'sale-recorded',
		record: {
			userId: 'kasir',
			orderNumber: 7,
			orderDate: formatDateYmdWita(new Date(soldAt).toISOString()),
			request: {
				id: saleId,
				shiftId: coordinatedId,
				payment: 'tunai',
				cash: 12000,
				items: [{ product_id: productId, jumlah: 1, product_price_token: priceToken }]
			},
			receipt: { total_amount: 10000, total_qty: 1, committed_at: new Date(soldAt).toISOString() }
		}
	} as const;
	// Penolakan harus terjadi sebelum komit. Menahan antrean saja tidak membatalkan D1.
	const projectedCount = () =>
		db
			.prepare('SELECT COUNT(*) AS n FROM buku_kas WHERE cabang_id=? AND idempotency_key=?')
			.bind(branch, `kiosk:${saleId}`)
			.first<number>('n');
	for (const mismatch of [{ total_amount: 9000 }, { total_qty: 2 }]) {
		const record = { ...sale.record, receipt: { ...sale.record.receipt, ...mismatch } };
		await assert.rejects(
			() => projectKioskEvent(platform, branch, { ...sale, record }),
			/Total transaksi pusat tidak cocok/
		);
		assert.equal(await projectedCount(), 0, 'Struk yang berbeda tidak boleh masuk buku kas');
		assert.deepEqual({ ...(await storedProduct()) }, { ...initialProduct });
	}
	const pendingStore = new Map<string, unknown>([
		['projection:ack', 1],
		['projection:tail', 2],
		[
			'projection:event:2',
			{ kind: 'sale-recorded', sequence: 2, recordKey: 'sale:request:' + saleId }
		],
		[
			'sale:request:' + saleId,
			{
				...sale.record,
				projectionSequence: 2,
				receipt: {
					...sale.record.receipt,
					items: [
						{
							nama: 'Jus Uji',
							jumlah: 1,
							tambahan: [],
							es: null,
							gula: null,
							catatan: 'Pisah'
						}
					]
				}
			}
		]
	]);
	const productionTx = {
		get: async <T>(key: string) => pendingStore.get(key) as T | undefined,
		put: async <T>(key: string, value: T) => {
			pendingStore.set(key, value);
		},
		delete: async (key: string) => pendingStore.delete(key)
	};
	const productionStore = {
		transaction: async (run: (arg: typeof productionTx) => Promise<unknown>) => run(productionTx)
	} as unknown as Parameters<typeof peekKioskProjection>[0];
	const feed = await readProductionPage(productionTx);
	assert.equal(feed.orders[0].key, 'kiosk:' + saleId);
	assert.equal(feed.orders[0].items[0].catatan, 'Pisah');
	assert.equal(JSON.stringify(feed).includes(priceToken), false);
	assert.equal(
		(await finishProduction(productionTx, 'unknown', 'operator', '2026-12-02T10:00:00.000Z')).state,
		'missing'
	);
	const stale = await peekKioskProjection(productionStore);
	assert.ok(stale && !stale.prepared);
	const completed = await finishProduction(
		productionTx,
		saleId,
		'operator',
		'2026-12-02T10:00:00.000Z'
	);
	assert.equal(completed.state, 'prepared');
	const replay = await finishProduction(productionTx, saleId, 'other', '2026-12-02T10:01:00.000Z');
	assert.ok(replay.state === 'prepared' && replay.replay && replay.prepared.by === 'operator');
	assert.equal(
		(await readProductionPage(productionTx)).orders[0].completed,
		'2026-12-02T10:00:00.000Z'
	);
	await projectKioskEvent(platform, branch, sale);
	assert.equal(await acknowledgeKioskProjection(productionStore, 2), false);
	const finished = await peekKioskProjection(productionStore);
	assert.ok(finished?.prepared);
	await projectKioskEvent(platform, branch, finished);
	await projectKioskEvent(platform, branch, finished);
	assert.equal(
		await db
			.prepare(
				'SELECT preparation_completed_by FROM buku_kas WHERE cabang_id=? AND idempotency_key=? AND preparation_state=?'
			)
			.bind(branch, 'kiosk:' + saleId, 'done')
			.first('preparation_completed_by'),
		'operator'
	);
	assert.ok(await acknowledgeKioskProjection(productionStore, 2, finished.prepared));
	assert.equal((await readProductionPage(productionTx)).orders.length, 0);
	const offlinePrepared = { by: 'operator', at: '2026-12-02T10:05:00.000Z' };
	await enqueueKioskProjection(
		productionTx,
		'sale-recorded',
		'sale:request:' + saleId,
		undefined,
		offlinePrepared
	);
	assert.equal((await readProductionPage(productionTx)).orders[0].completed, offlinePrepared.at);
	assert.deepEqual((await peekKioskProjection(productionStore))?.prepared, offlinePrepared);

	// Dua baris produk yang sama harus tetap bisa dibedakan tanpa mengubah struk tersimpan.
	const originalItem = {
		nama: 'Jus Uji',
		jumlah: 1,
		tambahan: [],
		es: 'sedikit',
		gula: null,
		catatan: 'Pisah'
	};
	const mixedReceipt = {
		...sale.record.receipt,
		total_qty: 2,
		total_amount: 27000,
		items: [
			originalItem,
			{ ...originalItem, tambahan: [{ id: 'jelly', nama: 'Jeli', harga: 2000 }] }
		]
	};
	const receiptBeforeFeed = structuredClone(mixedReceipt);
	pendingStore.set('sale:request:' + saleId, {
		...sale.record,
		request: {
			...sale.record.request,
			items: [
				{ ...sale.record.request.items[0], porsi: 'reguler' },
				{ ...sale.record.request.items[0], porsi: 'jumbo', add_on_ids: ['jelly'] }
			]
		},
		receipt: mixedReceipt
	});
	const mixedFeed = await readProductionPage(productionTx);
	assert.deepEqual(mixedFeed.orders[0].items, [
		{ ...originalItem, nama: 'Jus Uji (Reguler)' },
		{ ...originalItem, nama: 'Jus Uji (Jumbo)', tambahan: [{ nama: 'Jeli' }] }
	]);
	assert.deepEqual(mixedReceipt, receiptBeforeFeed);
	assert.equal(JSON.stringify(mixedFeed).includes(priceToken), false);

	const projected = await db
		.prepare(
			'SELECT COUNT(*) AS count FROM buku_kas WHERE cabang_id=? AND idempotency_key=? AND id_sesi_toko=? AND nomor_harian=7'
		)
		.bind(branch, `kiosk:${saleId}`, coordinatedId)
		.first<{ count: number }>();
	assert.equal(projected?.count, 1);
	const inventory = await db
		.prepare('SELECT stok FROM produk WHERE cabang_id=? AND id=?')
		.bind(branch, productId)
		.first<{ stok: number }>();
	assert.equal(inventory?.stok, 4, 'projection retry cannot deduct stock twice');
	await assert.rejects(
		() =>
			db.batch([
				db
					.prepare('INSERT INTO kiosk_inventory_projection_permit(cabang_id) VALUES (?)')
					.bind(branch),
				db.prepare('UPDATE produk SET stok=42 WHERE cabang_id=? AND id=?').bind(branch, productId),
				db
					.prepare('INSERT INTO kiosk_inventory_projection_permit(cabang_id) VALUES (?)')
					.bind(branch)
			]),
		/UNIQUE/
	);
	assert.equal(
		(
			await db
				.prepare('SELECT stok FROM produk WHERE cabang_id=? AND id=?')
				.bind(branch, productId)
				.first<{ stok: number }>()
		)?.stok,
		4
	);
	assert.equal(
		await db
			.prepare('SELECT cabang_id FROM kiosk_inventory_projection_permit WHERE cabang_id=?')
			.bind(branch)
			.first(),
		null
	);
	await assert.rejects(
		() =>
			db
				.prepare('UPDATE produk SET stok=99 WHERE cabang_id=? AND id=?')
				.bind(branch, productId)
				.run(),
		/KIOS_INVENTORY_FENCED/
	);
	// Katalog baru tidak boleh mengganti harga, struk, atau stok saat transaksi lama diulang.
	const readReceipt = () =>
		db
			.prepare('SELECT receipt_snapshot FROM buku_kas WHERE cabang_id=? AND idempotency_key=?')
			.bind(branch, `kiosk:${saleId}`)
			.first<string>('receipt_snapshot');
	const originalReceipt = await readReceipt();
	assert.ok(originalReceipt);
	assert.equal(JSON.parse(originalReceipt).items[0].harga, 10000);
	await projectKioskEvent(platform, branch, {
		sequence: 19,
		kind: 'catalog-updated',
		record: {
			sequence: 19,
			command: {
				action: 'update',
				target: { id: productId },
				fields: { harga: 14000, updated_at: new Date(soldAt + 1000).toISOString() }
			}
		}
	});
	assert.equal((await storedProduct())?.harga, 14000);
	await projectKioskEvent(platform, branch, sale);
	const changedPayment = { ...sale.record.request, cash: 15000 };
	await assert.rejects(
		() =>
			projectKioskEvent(platform, branch, {
				...sale,
				record: { ...sale.record, request: changedPayment }
			}),
		/Idempotency key sudah dipakai/
	);
	assert.equal(await projectedCount(), 1);
	assert.equal(await readReceipt(), originalReceipt);
	assert.equal((await storedProduct())?.stok, 4);

	// 0057: direct insert, tracked-flag insert with permit, and delete with permit stay fenced.
	const catalogProductId = `cat-${randomUUID().slice(0, 8)}`;
	await assert.rejects(
		() =>
			db
				.prepare(
					'INSERT INTO produk(id,cabang_id,nama,harga,stok,lacak_stok,lacak_bahan,is_active) VALUES (?,?,?,?,0,0,0,1)'
				)
				.bind(catalogProductId, branch, 'Direct Blocked', 15000)
				.run(),
		/KIOS_INVENTORY_FENCED/
	);
	await assert.rejects(
		() =>
			db.batch([
				db
					.prepare('INSERT INTO kiosk_inventory_projection_permit(cabang_id) VALUES (?)')
					.bind(branch),
				db
					.prepare(
						'INSERT INTO produk(id,cabang_id,nama,harga,stok,lacak_stok,lacak_bahan,is_active) VALUES (?,?,?,?,0,1,0,1)'
					)
					.bind(catalogProductId, branch, 'Tracked Insert Blocked', 15000),
				db.prepare('DELETE FROM kiosk_inventory_projection_permit WHERE cabang_id=?').bind(branch)
			]),
		/KIOS_INVENTORY_FENCED/
	);
	await assert.rejects(
		() =>
			db.batch([
				db
					.prepare('INSERT INTO kiosk_inventory_projection_permit(cabang_id) VALUES (?)')
					.bind(branch),
				db.prepare('DELETE FROM produk WHERE cabang_id=? AND id=?').bind(branch, productId),
				db.prepare('DELETE FROM kiosk_inventory_projection_permit WHERE cabang_id=?').bind(branch)
			]),
		/KIOS_INVENTORY_FENCED/
	);
	const catalogInsertEvent = {
		sequence: 20,
		kind: 'catalog-updated',
		record: {
			sequence: 20,
			command: {
				action: 'insert',
				rows: [
					{
						id: catalogProductId,
						nama: 'Jus Alpukat',
						harga: 22000,
						harga_jumbo: 27000,
						gambar: null,
						kategori_id: null,
						tipe: 'minuman',
						deskripsi: null,
						ekstra_ids: [],
						is_active: 1,
						created_at: '2026-12-01T00:00:00.000Z',
						updated_at: '2026-12-01T00:00:00.000Z'
					}
				]
			}
		}
	} as const;
	await projectKioskEvent(platform, branch, catalogInsertEvent);
	await projectKioskEvent(platform, branch, catalogInsertEvent); // idempotent replay
	assert.deepEqual(
		{
			...(await db
				.prepare(
					'SELECT nama, harga, harga_jumbo, is_active FROM produk WHERE cabang_id=? AND id=?'
				)
				.bind(branch, catalogProductId)
				.first())
		},
		{ nama: 'Jus Alpukat', harga: 22000, harga_jumbo: 27000, is_active: 1 }
	);
	await projectKioskEvent(platform, branch, {
		sequence: 21,
		kind: 'catalog-updated',
		record: {
			sequence: 21,
			command: {
				action: 'update',
				target: { id: catalogProductId },
				fields: { harga: 24000, updated_at: '2026-12-01T01:00:00.000Z' }
			}
		}
	});
	await projectKioskEvent(platform, branch, {
		sequence: 22,
		kind: 'catalog-updated',
		record: {
			sequence: 22,
			command: {
				action: 'deactivate',
				id: catalogProductId,
				updated_at: '2026-12-01T02:00:00.000Z'
			}
		}
	});
	assert.deepEqual(
		{
			...(await db
				.prepare('SELECT harga, is_active, tipe FROM produk WHERE cabang_id=? AND id=?')
				.bind(branch, catalogProductId)
				.first())
		},
		{ harga: 24000, is_active: 0, tipe: 'dihapus' }
	);
	assert.equal(
		(await getProdukListForBranch(platform, branch, 500)).some((p) => p.id === catalogProductId),
		false,
		'menu terhapus tidak kembali sebagai menu habis di daftar pemilik'
	);
	assert.equal(
		await db
			.prepare('SELECT cabang_id FROM kiosk_inventory_projection_permit WHERE cabang_id=?')
			.bind(branch)
			.first(),
		null
	);
	const forwardedCatalogCommands: Array<Record<string, unknown>> = [];
	const catalogCoordinatedPlatform = {
		env: {
			...platform.env,
			REALTIME_HUB: {
				idFromName: (name: string) => name,
				get: () => ({
					fetch: async (request: Request) => {
						if (new URL(request.url).pathname === '/owner/catalog') {
							const payload = (await request.json()) as {
								branch: string;
								input: Record<string, unknown>;
							};
							assert.equal(payload.branch, 'berau');
							forwardedCatalogCommands.push(payload.input);
							return Response.json({ ok: true, pending_sync: false });
						}
						return Response.json({ ok: true });
					}
				})
			}
		}
	} as unknown as App.Platform;
	await insertProdukRowsForBranch(catalogCoordinatedPlatform, branch, session, [
		{ id: 'svc-prod-1', nama: 'Jus Mangga', harga: 20000 }
	]);
	await updateProdukForBranch(
		catalogCoordinatedPlatform,
		branch,
		session,
		{ id: 'svc-prod-1' },
		{ harga: 21000 }
	);
	await deleteProdukForBranch(catalogCoordinatedPlatform, branch, session, 'svc-prod-1');
	assert.deepEqual(
		forwardedCatalogCommands.map((c) => c.action),
		['insert', 'update', 'deactivate']
	);
	// Formulir menu ikut lewat koordinator; pelacakan stok tetap terkunci dan resep disimpan bersama data produk.
	const saveForm = (produk: Record<string, unknown>, resep: SaveAtomicBody['resep'] = []) =>
		saveProductAtomicForBranch(catalogCoordinatedPlatform, branch, session, {
			produk: { nama: 'Jus Formulir', harga: 17000, ...produk },
			resep
		});
	forwardedCatalogCommands.length = 0;
	await saveForm({ id: productId, lacak_stok: true });
	await saveForm({});
	assert.deepEqual(
		forwardedCatalogCommands.map((c) => c.action),
		['update', 'insert']
	);
	const sentFields = forwardedCatalogCommands[0].fields as Record<string, unknown>;
	assert.equal(sentFields.nama, 'Jus Formulir');
	assert.equal('is_active' in sentFields, false, 'status habis tidak ikut ditimpa');
	await expectStatus(() => saveForm({ id: productId, lacak_stok: false }), 409);
	assert.equal(forwardedCatalogCommands.length, 2);
	// Resep selalu dikirim bersama perubahan menu dalam satu perintah (replace-all). Pembandingan dengan D1 tidak dipakai
	// karena D1 bisa tertinggal dari outbox koordinator.
	const recipeRow = (jumlah: number) => ({
		bahan_id: 'resep-bahan',
		porsi: 'reguler',
		jumlah_per_item: jumlah,
		jumlah_dasar_per_item: jumlah
	});
	const recipeProduk = { id: recipeProductId, lacak_bahan: true, lacak_stok: false };
	forwardedCatalogCommands.length = 0;
	await saveForm(recipeProduk, [recipeRow(10)]);
	await saveForm(recipeProduk, [recipeRow(12)]);
	assert.deepEqual(
		forwardedCatalogCommands.map((c) => c.action),
		['recipe', 'recipe']
	);
	const recipeCommand = forwardedCatalogCommands[1];
	assert.equal((recipeCommand.fields as { harga: number }).harga, 17000);
	assert.equal(recipeCommand.produk_id, recipeProductId);
	assert.equal((recipeCommand.rows as Array<{ jumlah_per_item: number }>)[0].jumlah_per_item, 12);
	await assert.rejects(
		() =>
			db
				.prepare(
					"UPDATE resep_produk SET jumlah_per_item=99 WHERE cabang_id='berau' AND produk_id=?"
				)
				.bind(recipeProductId)
				.run(),
		/KIOS_INVENTORY_FENCED/,
		'tulis langsung ke resep tetap ditolak'
	);
	// Proyeksi koordinator menggantikan seluruh resep menu dalam satu batch permit.
	const command = parseKioskCatalogCommand(recipeCommand, new Date().toISOString());
	assert.ok(command.action === 'recipe');
	await projectKioskCatalog(db, branch, { sequence: 99, command });
	assert.equal(
		await db
			.prepare('SELECT harga FROM produk WHERE cabang_id=? AND id=?')
			.bind(branch, recipeProductId)
			.first('harga'),
		17000
	);
	const projectedRecipes = await db
		.prepare('SELECT id, jumlah_per_item FROM resep_produk WHERE cabang_id=? AND produk_id=?')
		.bind('berau', recipeProductId)
		.all<{ id: string; jumlah_per_item: number }>();
	assert.deepEqual(
		projectedRecipes.results.map((r) => ({ id: r.id, jumlah_per_item: r.jumlah_per_item })),
		[{ id: command.rows[0].id, jumlah_per_item: 12 }]
	);
	const closing = {
		sequence: 3,
		kind: 'shift-closed',
		record: { ...shift, closedAt: openedAt + 5000 }
	} as const;
	await projectKioskEvent(platform, branch, closing);
	await projectKioskEvent(platform, branch, closing);
	await projectKioskEvent(platform, branch, opening);
	assert.equal(await activeCount('berau'), 0, 'late open replay cannot reopen a closed shift');
	await db.prepare('DELETE FROM kiosk_shift_cutover WHERE cabang_id=?').bind('berau').run();
	openedIds.push(coordinatedId);

	// 1. Buka pertama sukses.
	const id1 = `sesi-${randomUUID()}`;
	const first = await insertSesiTokoRows(
		drizzleDb,
		db,
		'berau',
		session,
		undefined,
		openPayload(id1, 50000.4)
	);
	openedIds.push(id1);
	await assert.rejects(() => pause('berau'), /KIOS_SHIFT_STILL_OPEN/);
	await pause('samarinda');
	assert.equal(await activeCount('berau'), 1);
	await db.prepare('DELETE FROM kiosk_shift_cutover WHERE cabang_id=?').bind('samarinda').run();
	assert.equal(first.ok, true);
	assert.equal((first.data[0] as { kas_awal: number }).kas_awal, 50000);
	assert.equal(await activeCount(), 1);
	const closeAt = '2026-10-05T00:10:00.000Z';
	await expectStatus(
		() =>
			closeViaPatch('berau', id1, {
				waktu_tutup: closeAt,
				is_active: false,
				kas_awal: 100,
				waktu_buka: '2026-10-04T00:00:00.000Z',
				created_at: '2026-10-04T00:00:00.000Z',
				cabang_id: 'samarinda',
				kas_akhir: 60000
			}),
		400
	);
	await expectStatus(
		() =>
			closeViaPatch('berau', id1, { waktu_tutup: '2026-10-04T23:59:59.000Z', is_active: false }),
		400
	);
	await expectStatus(
		() => closeViaPatch('samarinda', id1, { waktu_tutup: closeAt, is_active: false }),
		404
	);
	const openingAfterRejectedPatch = (await db
		.prepare(
			`SELECT kas_awal, waktu_buka, is_active FROM sesi_toko WHERE cabang_id = 'berau' AND id = ?`
		)
		.bind(id1)
		.first()) as { kas_awal?: number; waktu_buka?: string; is_active?: number } | null;
	assert.equal(Number(openingAfterRejectedPatch?.kas_awal), 50000);
	assert.equal(openingAfterRejectedPatch?.waktu_buka, '2026-10-05T00:00:00.000Z');
	assert.equal(Number(openingAfterRejectedPatch?.is_active), 1);

	// Close valid hanya sekali; retry sama idempoten, waktu lain tidak menulis ulang histori.
	const closeResponse = await closeViaPatch('berau', id1, {
		waktu_tutup: closeAt,
		is_active: false
	});
	assert.equal(closeResponse.status, 200);
	assert.deepEqual(await closeResponse.json(), { ok: true, duplicate: false });
	const closeRetry = await closeViaPatch('berau', id1, {
		waktu_tutup: closeAt,
		is_active: false
	});
	assert.equal(closeRetry.status, 200);
	assert.deepEqual(await closeRetry.json(), { ok: true, duplicate: true });
	await expectStatus(
		() =>
			closeViaPatch('berau', id1, {
				waktu_tutup: '2026-10-05T00:11:00.000Z',
				is_active: false
			}),
		409
	);
	assert.equal(await activeCount(), 0);

	// Cabang berbeda memiliki invariant aktif masing-masing.
	await insertSesiTokoRows(
		drizzleDb,
		db,
		'samarinda',
		{ ...session, branch: 'samarinda' },
		undefined,
		openPayload(otherBranchId)
	);
	assert.equal(await activeCount('samarinda'), 1);
	await insertSesiTokoRows(
		drizzleDb,
		db,
		'balikpapan',
		{ ...session, branch: 'balikpapan' },
		undefined,
		openPayload(siblingBranchId)
	);
	assert.equal(await activeCount('balikpapan'), 1);

	// Handler HTTP asli juga memetakan kontensi ke satu 200 dan satu 409.
	await db
		.prepare(`UPDATE sesi_toko SET is_active = 0 WHERE cabang_id = 'samarinda' AND id = ?`)
		.bind(otherBranchId)
		.run();
	const httpIdA = `sesi-${randomUUID()}`;
	const httpIdB = `sesi-${randomUUID()}`;
	otherBranchIds.push(httpIdA, httpIdB);
	const httpResults = await Promise.allSettled([
		openViaPost('samarinda', httpIdA),
		openViaPost('samarinda', httpIdB)
	]);
	const httpFulfilled = httpResults.filter(
		(result): result is PromiseFulfilledResult<Response> => result.status === 'fulfilled'
	);
	const httpRejected = httpResults.filter((result) => result.status === 'rejected');
	assert.equal(httpFulfilled.length, 1);
	assert.equal(httpFulfilled[0].value.status, 200);
	assert.equal(httpRejected.length, 1);
	assert.equal((httpRejected[0] as PromiseRejectedResult).reason?.status, 409);
	assert.equal(await activeCount('samarinda'), 1);

	// 2. Dua buka bersamaan: tepat satu aktif, kalah 409 tanpa mutasi.
	// Sesi lama sudah ditutup melalui handler; tidak pernah aktif kembali.
	const idA = `sesi-${randomUUID()}`;
	const idB = `sesi-${randomUUID()}`;
	const results = await Promise.allSettled([
		insertSesiTokoRows(drizzleDb, db, 'berau', session, undefined, openPayload(idA)),
		insertSesiTokoRows(drizzleDb, db, 'berau', session, undefined, openPayload(idB))
	]);
	const fulfilled = results.filter((r) => r.status === 'fulfilled');
	const rejected = results.filter((r) => r.status === 'rejected');
	assert.equal(fulfilled.length + rejected.length, 2);
	assert.equal(await activeCount(), 1);
	for (const r of rejected) {
		assert.equal((r as PromiseRejectedResult).reason?.status, 409);
	}
	assert.equal(rejected.length, 1);
	openedIds.push(idA, idB);

	// 3. Concurrent close CAS: satu snapshot menang, penutupan berbeda kalah 409.
	const activeSession = (await db
		.prepare(`SELECT id FROM sesi_toko WHERE cabang_id = 'berau' AND is_active = 1 LIMIT 1`)
		.first()) as { id?: string } | null;
	assert.ok(activeSession?.id);
	const closeRace = await Promise.allSettled([
		closeViaPatch('berau', activeSession.id, {
			waktu_tutup: '2026-10-05T00:20:00.000Z',
			is_active: false
		}),
		closeViaPatch('berau', activeSession.id, {
			waktu_tutup: '2026-10-05T00:21:00.000Z',
			is_active: false
		})
	]);
	const closeWins = closeRace.filter(
		(result): result is PromiseFulfilledResult<Response> => result.status === 'fulfilled'
	);
	const closeConflicts = closeRace.filter((result) => result.status === 'rejected');
	assert.equal(closeWins.length, 1);
	assert.equal(closeWins[0].value.status, 200);
	assert.equal(closeConflicts.length, 1);
	assert.equal((closeConflicts[0] as PromiseRejectedResult).reason?.status, 409);
	const closedRace = (await db
		.prepare(
			`SELECT kas_awal, is_active, waktu_tutup FROM sesi_toko WHERE cabang_id = 'berau' AND id = ?`
		)
		.bind(activeSession.id)
		.first()) as { kas_awal?: number; is_active?: number; waktu_tutup?: string } | null;
	assert.equal(Number(closedRace?.kas_awal), 50000);
	assert.equal(Number(closedRace?.is_active), 0);
	assert.ok(
		closedRace?.waktu_tutup === '2026-10-05T00:20:00.000Z' ||
			closedRace?.waktu_tutup === '2026-10-05T00:21:00.000Z'
	);
	assert.equal(await activeCount(), 0);

	// 4. Retry ID lama stabil; fingerprint berbeda tidak mengubah sesi.
	const retry = await insertSesiTokoRows(
		drizzleDb,
		db,
		'berau',
		session,
		undefined,
		openPayload(id1)
	);
	assert.equal((retry as { duplicate?: boolean }).duplicate, true);
	await expectStatus(
		() => insertSesiTokoRows(drizzleDb, db, 'berau', session, undefined, openPayload(id1, 60000)),
		409
	);
	const retained = (await db
		.prepare(`SELECT kas_awal FROM sesi_toko WHERE cabang_id = 'berau' AND id = ?`)
		.bind(id1)
		.first()) as { kas_awal?: number } | null;
	assert.equal(Number(retained?.kas_awal), 50000);
	assert.equal(await activeCount(), 0);

	// 5. Validasi: kas negatif/NaN, waktu rusak, multi-baris → 400.
	await expectStatus(
		() =>
			insertSesiTokoRows(
				drizzleDb,
				db,
				'berau',
				session,
				undefined,
				openPayload(`sesi-${randomUUID()}`, -1)
			),
		400
	);
	await expectStatus(
		() =>
			insertSesiTokoRows(
				drizzleDb,
				db,
				'berau',
				session,
				undefined,
				openPayload(`sesi-${randomUUID()}`, Number.NaN)
			),
		400
	);
	await expectStatus(
		() =>
			insertSesiTokoRows(
				drizzleDb,
				db,
				'berau',
				session,
				undefined,
				openPayload(`sesi-${randomUUID()}`, '')
			),
		400
	);
	await expectStatus(
		() =>
			insertSesiTokoRows(drizzleDb, db, 'berau', session, undefined, [
				{ id: `sesi-${randomUUID()}`, kas_awal: 1000, waktu_buka: 'bukan-tanggal' }
			]),
		400
	);
	await expectStatus(
		() =>
			insertSesiTokoRows(drizzleDb, db, 'berau', session, undefined, [
				...openPayload(`sesi-${randomUUID()}`),
				...openPayload(`sesi-${randomUUID()}`)
			]),
		400
	);
	assert.equal(await activeCount(), 0);

	// 6. Setelah semua penutupan, sesi baru dapat dibuka tanpa mengaktifkan histori lama.
	const id2 = `sesi-${randomUUID()}`;
	await insertSesiTokoRows(drizzleDb, db, 'berau', session, undefined, openPayload(id2));
	openedIds.push(id2);
	assert.equal(await activeCount(), 1);

	console.log('sesi-toko: all assertions passed');
} finally {
	for (const id of openedIds) {
		if (!id) continue;
		await db.prepare(`DELETE FROM sesi_toko WHERE cabang_id = 'berau' AND id = ?`).bind(id).run();
	}
	for (const id of otherBranchIds) {
		await db
			.prepare(`DELETE FROM sesi_toko WHERE cabang_id = 'samarinda' AND id = ?`)
			.bind(id)
			.run();
	}
	await db
		.prepare(`DELETE FROM sesi_toko WHERE cabang_id = 'balikpapan' AND id = ?`)
		.bind(siblingBranchId)
		.run();
	await close();
}

// Dashboard pemilik reads and changes a fenced shift via the same authority as the kiosk.
{
	const { db, close } = await createTestD1();
	const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
	let unavailable = false;
	let resetBudgetAllowed = true;
	const active = {
		state: 'open',
		id: 'kiosk-active',
		openingCash: 12000,
		salesSummary: { cashSales: 5000, nonCashSales: 7000, expectedCash: 17000, saleCount: 2 }
	};
	const env = {
		DB_BERAU_GROUP: db,
		REALTIME_HUB: {
			idFromName: (name: string) => name,
			get: (name: unknown) => ({
				fetch: async (request: Request) => {
					const path = new URL(request.url).pathname;
					if (path === '/rate-limit') {
						assert.equal(name, 'berau');
						assert.equal(
							((await request.json()) as { identifier: string }).identifier,
							`shift-pin-reset:user:${session.userId}`
						);
						return Response.json({ allowed: resetBudgetAllowed });
					}
					assert.equal(name, 'cashier:berau');
					const body = (await request.json()) as Record<string, unknown>;
					calls.push({ path, body });
					if (unavailable) return new Response(null, { status: 503 });
					if (path === '/owner/shift-status')
						return Response.json({ shift: active, pinRequired: true });
					if (path === '/owner/shift-pin-reset') return Response.json({ status: 'reset' });
					if (body.pin !== '9876') return Response.json({ status: 'policy-blocked' });
					return Response.json({ status: path === '/owner/shift-open' ? 'opened' : 'closed' });
				}
			})
		}
	};
	const event = (method: string, body?: object, role = 'pemilik', branch?: string) => {
		const url = new URL('https://test.invalid/api/sesi-toko?control=1');
		if (branch) url.searchParams.set('branch', branch);
		return {
			url,
			request: new Request(url, { method, body: body && JSON.stringify(body) }),
			locals: { authSession: { ...session, role } },
			platform: { env }
		} as unknown as Parameters<typeof getSession>[0];
	};
	try {
		assert.deepEqual(await (await getSession(event('GET'))).json(), { source: 'd1' });
		assert.equal(calls.length, 0);
		await db.prepare("INSERT INTO kiosk_shift_cutover(cabang_id) VALUES ('berau')").run();
		assert.deepEqual(await (await getSession(event('GET'))).json(), {
			source: 'kiosk',
			shift: active,
			pinRequired: true
		});
		await assert.rejects(async () => getSession(event('GET', undefined, 'pemilik', 'samarinda')), {
			status: 403
		});
		await assert.rejects(
			async () => closeSessionPatch(event('PATCH', { id: 'kiosk-active' }, 'kasir')),
			{ status: 403 }
		);
		await assert.rejects(
			async () => closeSessionPatch(event('PATCH', { id: 'kiosk-active', pin: '0000' })),
			{ status: 403 }
		);
		assert.equal(
			(
				await closeSessionPatch(
					event('PATCH', { id: 'kiosk-active', pin: '9876', userId: 'forged' })
				)
			).status,
			200
		);
		assert.deepEqual(calls.at(-1), {
			path: '/owner/shift-close',
			body: { branch: 'berau', actorId: session.userId, id: 'kiosk-active', pin: '9876' }
		});
		assert.equal(
			(await openSessionPost(event('POST', { id: 'new-shift', openingCash: 12000, pin: '9876' })))
				.status,
			200
		);
		assert.deepEqual(calls.at(-1), {
			path: '/owner/shift-open',
			body: {
				branch: 'berau',
				actorId: session.userId,
				id: 'new-shift',
				openingCash: 12000,
				pin: '9876'
			}
		});
		const password = 'Owner-fixture-password';
		await db
			.prepare('INSERT INTO profil(id,cabang_id,username,password,role) VALUES(?,?,?,?,?)')
			.bind(session.userId, 'berau', session.username, await bcrypt.hash(password, 4), 'pemilik')
			.run();
		const countBeforeReset = calls.length;
		const resetBody = { password, newPin: '6825', actorId: 'forged' };
		await assert.rejects(async () => resetShiftPinPut(event('PUT', resetBody, 'kasir')), {
			status: 403
		});
		await assert.rejects(
			async () => resetShiftPinPut(event('PUT', resetBody, 'pemilik', 'samarinda')),
			{
				status: 403
			}
		);
		await assert.rejects(
			async () => resetShiftPinPut(event('PUT', { ...resetBody, password: 'wrong-password' })),
			{ status: 403 }
		);
		await assert.rejects(
			async () => resetShiftPinPut(event('PUT', { ...resetBody, newPin: '1111' })),
			{
				status: 400
			}
		);
		resetBudgetAllowed = false;
		await assert.rejects(async () => resetShiftPinPut(event('PUT', resetBody)), { status: 429 });
		assert.equal(calls.length, countBeforeReset);
		resetBudgetAllowed = true;
		assert.deepEqual(await (await resetShiftPinPut(event('PUT', resetBody))).json(), { ok: true });
		assert.deepEqual(calls.at(-1), {
			path: '/owner/shift-pin-reset',
			body: { branch: 'berau', actorId: session.userId, newPin: '6825' }
		});
		unavailable = true;
		await assert.rejects(async () => resetShiftPinPut(event('PUT', resetBody)), { status: 503 });
		await assert.rejects(async () => getSession(event('GET')), { status: 503 });
		await assert.rejects(
			async () => openSessionPost(event('POST', { id: 'new-shift', openingCash: 12000 })),
			{ status: 503 }
		);
		assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM sesi_toko').first('n'), 0);
	} finally {
		await close();
	}
}

// Kasir yang sudah lolos modal PIN web (unlockedPages berisi 'beranda') meneruskan
// pinVerifiedByWebSession=true ke koordinator agar tidak diminta PIN dua kali.
{
	const { changeCashierShift } = await import('../lib/server/kiosk/cashierShift');
	const forwarded: Array<Record<string, unknown>> = [];
	const platform = {
		env: {
			REALTIME_HUB: {
				idFromName: (name: string) => name,
				get: () => ({
					fetch: async (request: Request) => {
						forwarded.push((await request.json()) as Record<string, unknown>);
						return Response.json({ ok: true, status: 'opened' });
					}
				})
			}
		}
	} as unknown as App.Platform;
	const cookies = {
		get: (name: string) =>
			name === 'zatiaras_kiosk_samarinda' ? '11111111-1111-4111-8111-111111111111' : undefined
	};
	const scope = { branch: 'samarinda' as const, sid: 'sid-1', pairedWebSession: true };
	const future = Date.now() + 300_000;
	const validWebSession = {
		id: 'sess-1',
		userId: 'kasir-1',
		username: 'kasir',
		role: 'kasir' as const,
		branch: 'samarinda' as const,
		createdAt: Date.now(),
		expiresAt: future + 600_000,
		unlockedPages: ['beranda'],
		unlockExpiresAt: future
	};
	const payload = {
		action: 'open',
		id: 'shift-open-1',
		openingCash: 50_000,
		expectedBranch: 'samarinda',
		expectedUserId: 'kasir-1'
	};
	await changeCashierShift(platform, cookies, scope, payload, validWebSession);
	assert.equal(forwarded.at(-1)?.pinVerifiedByWebSession, true);

	// Tidak meneruskan bypass saat unlock kedaluwarsa, beda kasir, beda cabang, atau pin dikirim.
	await changeCashierShift(platform, cookies, scope, payload, {
		...validWebSession,
		unlockExpiresAt: Date.now() - 1000
	});
	assert.equal(forwarded.at(-1)?.pinVerifiedByWebSession, undefined);

	await changeCashierShift(platform, cookies, scope, payload, {
		...validWebSession,
		userId: 'kasir-lain'
	});
	assert.equal(forwarded.at(-1)?.pinVerifiedByWebSession, undefined);

	await changeCashierShift(platform, cookies, scope, payload, {
		...validWebSession,
		branch: 'balikpapan' as const
	});
	assert.equal(forwarded.at(-1)?.pinVerifiedByWebSession, undefined);

	await changeCashierShift(platform, cookies, scope, { ...payload, pin: '9876' }, validWebSession);
	assert.equal(forwarded.at(-1)?.pinVerifiedByWebSession, undefined);
}
