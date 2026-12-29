import { readProductionPage, finishProduction } from '../../lib/server/kiosk/kioskProduction';
import {
	acknowledgeKioskProjection,
	enqueueKioskProjection,
	peekKioskProjection
} from '../../lib/server/kiosk/kioskProjectionQueue';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { branchContext } from '../../lib/server/branchResolver';
import { formatDateYmdWita } from '../../lib/utils/dateTime';
import { readKioskOrderHandoff } from '../../lib/server/kiosk/kioskOrderHandoff';
import { allocateNomorHarian } from '../../lib/server/checkout/nomorHarian';
import { projectKioskEvent } from '../../lib/server/kiosk/kioskD1Projection';
import { signPosPricingToken } from '../../lib/server/posPricingToken';
import { db, activeCount, openViaPost, closeViaPatch } from './sesiTokoFixture';

export async function checkKioskProjection() {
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

	return {
		pause,
		coordinatedId,
		branch,
		platform,
		openedAt,
		shift,
		opening,
		productId,
		recipeProductId
	};
}
