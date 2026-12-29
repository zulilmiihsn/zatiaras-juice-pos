import assert from 'node:assert/strict';
import { listOrderQueue } from '../../lib/server/orderQueue/useCase';
import { webKey } from '../../lib/server/webOrders/mapping';
import {
	acceptWebOrder,
	listWebOrdersForBranch,
	rejectWebOrder,
	syncWebOrderProgress
} from '../../lib/server/webOrders/useCase';
import { WebOrderError } from '../../lib/server/webOrders/types';
import { loadPublicMenu } from '../../lib/server/webOrders/publicMenu';
import { POST as acceptWebOrderRoute } from '../../routes/api/antrean/web/[id]/terima/+server';
import type { checkWebOrderAcceptance } from './webOrderAcceptChecks';
import {
	db,
	samarinda,
	session,
	kasirSession,
	platform,
	fakeWeb,
	webOrder
} from './webOrderFixture';

export async function checkWebOrderProgressAndMenu({
	outlet,
	web
}: Pick<Awaited<ReturnType<typeof checkWebOrderAcceptance>>, 'outlet' | 'web'>) {
	// Sinkron kemajuan antrean POS ke situs pesan; kunci non-web diabaikan.
	await syncWebOrderProgress(platform, samarinda, webKey('ZT-ABC234'), 'done', {
		fetchImpl: web.fetchImpl
	});
	assert.equal(web.orders.get('ZT-ABC234')?.state, 'READY');
	const callsBefore = web.calls.length;
	await syncWebOrderProgress(platform, samarinda, 'antrean-biasa-1', 'done', {
		fetchImpl: web.fetchImpl
	});
	assert.equal(web.calls.length, callsBefore);

	// Menu tidak cocok: ditolak, tidak ada penjualan.
	const web2 = fakeWeb([
		webOrder('ZT-BBB222', {
			items: [{ menuItemId: 'x', name: 'Menu Tak Ada', qty: 1, unitPrice: 1000 }]
		})
	]);
	await assert.rejects(
		acceptWebOrder(platform, samarinda, session, 'ZT-BBB222', { fetchImpl: web2.fetchImpl }),
		(e: unknown) => e instanceof WebOrderError && e.status === 422 && /Menu Tak Ada/.test(e.message)
	);

	// Harga web beda dari POS: ditolak, tidak diam-diam dipilih salah satu.
	const web3 = fakeWeb([
		webOrder('ZT-CCC333', {
			total: 14000,
			payTotal: 14012,
			uniqueCode: 12
		})
	]);
	await assert.rejects(
		acceptWebOrder(platform, samarinda, session, 'ZT-CCC333', { fetchImpl: web3.fetchImpl }),
		(e: unknown) => e instanceof WebOrderError && e.status === 409
	);

	// Dana QRIS dicocokkan manual sebelum Terima; perubahan harga tidak membatalkan dana.
	{
		const id = 'ZT-QRX237';
		const key = webKey(id);
		const received = 25_037;
		await db
			.prepare(
				`INSERT INTO produk (id, cabang_id, nama, harga, stok, lacak_stok, lacak_bahan, is_active)
				 VALUES ('p-paid', 'samarinda', 'Jus QRIS', 10000, 3, 1, 0, 1),
				        ('p-side', 'samarinda', 'Es QRIS', 15000, 3, 1, 0, 1)`
			)
			.run();
		const menu = await loadPublicMenu(platform, 'juanda');
		const items = ['p-paid', 'p-side'].map((posProductId) => {
			const item = menu.items.find((product) => product.id === posProductId);
			assert.ok(item);
			return { menuItemId: item.id, posProductId, qty: 1, unitPrice: item.price };
		});
		assert.deepEqual(
			items.map(({ unitPrice }) => unitPrice),
			[10_000, 15_000]
		);
		const paid = fakeWeb([
			webOrder(id, {
				total: 25_000,
				uniqueCode: 37,
				payTotal: received,
				items
			})
		]);
		const deps = { fetchImpl: paid.fetchImpl };
		const accept = () => acceptWebOrder(platform, samarinda, session, id, deps);
		const setPrices = (juice: number, side: number) =>
			db
				.prepare(
					`UPDATE produk SET harga = CASE id WHEN 'p-paid' THEN ? ELSE ? END
					 WHERE cabang_id = 'samarinda' AND id IN ('p-paid', 'p-side')`
				)
				.bind(juice, side)
				.run();
		const sales = () =>
			db
				.prepare(
					"SELECT nominal, nomor_harian FROM buku_kas WHERE cabang_id = 'samarinda' AND idempotency_key = ?"
				)
				.bind(key)
				.all<{ nominal: number; nomor_harian: number }>();
		const stock = () =>
			db
				.prepare(
					`SELECT stok FROM produk WHERE cabang_id = 'samarinda' AND id IN ('p-paid', 'p-side')
					 ORDER BY id`
				)
				.raw();

		const pending = await listWebOrdersForBranch(platform, samarinda, deps);
		assert.equal(pending.orders[0].payTotal, received);
		// Kedua perubahan harga bisa saling menutupi walau total masih sama.
		for (const side of [15_000, 12_000]) {
			await setPrices(13_000, side);
			await assert.rejects(
				accept(),
				(error: unknown) => error instanceof WebOrderError && error.status === 409
			);
		}
		const waiting = await listWebOrdersForBranch(platform, samarinda, deps);
		assert.deepEqual(
			waiting.orders.map(({ id, total, payTotal }) => [id, total, payTotal]),
			[[id, 25_000, received]]
		);
		assert.deepEqual(paid.calls, []);
		assert.equal((await sales()).results.length, 0);
		assert.deepEqual(await stock(), [[3], [3]]);

		// Setelah rekonsiliasi, hanya harga menu masuk omzet. Retry tidak membaca harga baru.
		await setPrices(10_000, 15_000);
		const recorded = await accept();
		assert.equal(recorded.idempotent, false);
		assert.equal(paid.orders.get(id)?.state, 'PREPARING');
		await setPrices(13_000, 15_000);
		assert.equal((await accept()).idempotent, true);
		assert.deepEqual(
			(await sales()).results.map((sale) => ({ ...sale })),
			[{ nominal: 25_000, nomor_harian: recorded.nomor_harian }]
		);
		assert.deepEqual(await stock(), [[2], [2]]);
		assert.equal(paid.orders.get(id)?.payTotal, received);
	}

	// Nama menu ganda di POS = ambigu = ditolak.
	await db
		.prepare(
			`INSERT INTO produk (id, cabang_id, nama, harga, stok, lacak_stok, lacak_bahan, is_active)
			 VALUES ('p-web-2', 'samarinda', 'jus web', 15000, 0, 0, 0, 1)`
		)
		.run();
	const web4 = fakeWeb([webOrder('ZT-DDD444')]);
	await assert.rejects(
		acceptWebOrder(platform, samarinda, session, 'ZT-DDD444', { fetchImpl: web4.fetchImpl }),
		(e: unknown) => e instanceof WebOrderError && e.status === 422
	);

	// Tolak: situs pesan jadi CANCELLED; tak bisa ditolak bila sudah jadi penjualan.
	await rejectWebOrder(platform, samarinda, 'ZT-DDD444', { fetchImpl: web4.fetchImpl });
	assert.equal(web4.orders.get('ZT-DDD444')?.state, 'CANCELLED');
	await assert.rejects(
		rejectWebOrder(platform, samarinda, 'ZT-ABC234', { fetchImpl: web.fetchImpl }),
		(e: unknown) => e instanceof WebOrderError && e.status === 409
	);
	await assert.rejects(
		rejectWebOrder(platform, samarinda, 'bukan-kode', { fetchImpl: web.fetchImpl }),
		(e: unknown) => e instanceof WebOrderError && e.status === 400
	);

	// Penjualan sah tetapi situs pesan gagal dikabari: daftar berikutnya menyusul statusnya.
	await db.prepare(`DELETE FROM produk WHERE id = 'p-web-2'`).run();
	const web5 = fakeWeb([webOrder('ZT-EEE555', { uniqueCode: 5, payTotal: 15005 })]);
	const flaky = async (input: string, init?: RequestInit) => {
		if (init?.method === 'POST') throw new Error('putus saat sinkron');
		return web5.fetchImpl(input, init);
	};
	const partial = await acceptWebOrder(platform, samarinda, session, 'ZT-EEE555', {
		fetchImpl: flaky
	});
	assert.equal(partial.webSynced, false);
	assert.equal(web5.orders.get('ZT-EEE555')?.state, 'AWAITING_CASHIER');
	const relist = await listWebOrdersForBranch(platform, samarinda, { fetchImpl: web5.fetchImpl });
	assert.equal(relist.orders.length, 0, 'sudah jadi penjualan: tidak muncul lagi sebagai menunggu');
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(web5.orders.get('ZT-EEE555')?.state, 'PREPARING', 'status disusul otomatis');
	assert.equal(web5.orders.get('ZT-EEE555')?.queueNumber, partial.nomor_harian);

	// Jalur D1 lama (sebelum fence kios): dua perangkat menerima ID yang sama bersamaan.
	// Satu commit menang; yang kalah dibaca dari idempotency_key yang sama, bukan penjualan kedua.
	const saleByKey = (key: string) =>
		db
			.prepare(
				`SELECT COUNT(*) AS n, COALESCE(SUM(nominal), 0) AS total, MIN(nomor_harian) AS nomor
				 FROM buku_kas WHERE cabang_id = 'samarinda' AND idempotency_key = ?`
			)
			.bind(key)
			.first<{ n: number; total: number; nomor: number | null }>();
	const queueCountFor = async (key: string) =>
		(await listOrderQueue(db, samarinda, { state: 'processing', limit: 50 })).items.filter(
			(item) => item.idempotency_key === key
		).length;
	const concWeb = fakeWeb([webOrder('ZT-CNC222', { uniqueCode: 22, payTotal: 15022 })]);
	const concOther = { userId: 'owner-web-2', username: 'owner2', role: 'pemilik' };
	const [conc1, conc2] = await Promise.all([
		acceptWebOrder(platform, samarinda, session, 'ZT-CNC222', { fetchImpl: concWeb.fetchImpl }),
		acceptWebOrder(platform, samarinda, concOther, 'ZT-CNC222', { fetchImpl: concWeb.fetchImpl })
	]);
	assert.deepEqual(
		[conc1.idempotent, conc2.idempotent].sort(),
		[false, true],
		'tidak ada dua pemenang bersamaan'
	);
	assert.equal(conc1.nomor_harian, conc2.nomor_harian);
	assert.ok(conc1.nomor_harian && conc1.nomor_harian > 0);
	assert.equal(conc1.webSynced, true);
	assert.equal(conc2.webSynced, true);
	const concSale = await saleByKey(webKey('ZT-CNC222'));
	assert.deepEqual(
		{ n: concSale?.n, total: concSale?.total, nomor: concSale?.nomor },
		{ n: 1, total: 15000, nomor: conc1.nomor_harian },
		'satu penjualan D1 per ID web saat terima bersamaan'
	);
	assert.equal(await queueCountFor(webKey('ZT-CNC222')), 1, 'satu kartu antrean');
	assert.equal(concWeb.orders.get('ZT-CNC222')?.state, 'PREPARING');
	assert.equal(concWeb.orders.get('ZT-CNC222')?.queueNumber, conc1.nomor_harian);

	// Jalur D1 lama: dua ID berbeda bersamaan, masing-masing satu penjualan dan nomor sendiri.
	const difWeb = fakeWeb([
		webOrder('ZT-DIF222', { uniqueCode: 22, payTotal: 15022 }),
		webOrder('ZT-DIF333', {
			uniqueCode: 33,
			total: 30000,
			payTotal: 30033,
			items: [
				{
					menuItemId: 'm1',
					name: 'Jus Web',
					qty: 2,
					unitPrice: 15000,
					size: 'REG',
					sweet: 'LESS',
					ice: 'NONE'
				}
			]
		})
	]);
	const [dif1, dif2] = await Promise.all([
		acceptWebOrder(platform, samarinda, session, 'ZT-DIF222', { fetchImpl: difWeb.fetchImpl }),
		acceptWebOrder(platform, samarinda, concOther, 'ZT-DIF333', { fetchImpl: difWeb.fetchImpl })
	]);
	assert.equal(dif1.idempotent, false);
	assert.equal(dif2.idempotent, false);
	assert.ok(dif1.nomor_harian && dif2.nomor_harian && dif1.nomor_harian !== dif2.nomor_harian);
	const difSale1 = await saleByKey(webKey('ZT-DIF222'));
	const difSale2 = await saleByKey(webKey('ZT-DIF333'));
	assert.deepEqual(
		{ n: difSale1?.n, total: difSale1?.total, nomor: difSale1?.nomor },
		{ n: 1, total: 15000, nomor: dif1.nomor_harian }
	);
	assert.deepEqual(
		{ n: difSale2?.n, total: difSale2?.total, nomor: difSale2?.nomor },
		{ n: 1, total: 30000, nomor: dif2.nomor_harian }
	);
	assert.equal(await queueCountFor(webKey('ZT-DIF222')), 1);
	assert.equal(await queueCountFor(webKey('ZT-DIF333')), 1);
	assert.equal(difWeb.orders.get('ZT-DIF222')?.queueNumber, dif1.nomor_harian);
	assert.equal(difWeb.orders.get('ZT-DIF333')?.queueNumber, dif2.nomor_harian);

	// Jalur D1 lama: respons terima hilang sesudah commit (sinkron web gagal), kasir mengulang ID sama.
	// Hasil pertama dibuang seperti respons yang tak pernah sampai; retry harus membaca commit yang sama.
	const lostWeb = fakeWeb([webOrder('ZT-LST222', { uniqueCode: 44, payTotal: 15044 })]);
	const lostFirst = await acceptWebOrder(platform, samarinda, session, 'ZT-LST222', {
		fetchImpl: async (input, init) =>
			init?.method === 'POST' ? new Response(null, { status: 503 }) : lostWeb.fetchImpl(input, init)
	});
	assert.equal(lostFirst.idempotent, false);
	assert.equal(lostFirst.webSynced, false);
	assert.ok(lostFirst.nomor_harian && lostFirst.nomor_harian > 0);
	const lostRetry = await acceptWebOrder(platform, samarinda, session, 'ZT-LST222', {
		fetchImpl: lostWeb.fetchImpl
	});
	assert.equal(lostRetry.idempotent, true, 'retry pasca-respons hilang, bukan penjualan kedua');
	assert.equal(lostRetry.nomor_harian, lostFirst.nomor_harian);
	assert.equal(lostRetry.webSynced, true);
	const lostSale = await saleByKey(webKey('ZT-LST222'));
	assert.deepEqual(
		{ n: lostSale?.n, total: lostSale?.total, nomor: lostSale?.nomor },
		{ n: 1, total: 15000, nomor: lostFirst.nomor_harian }
	);
	assert.equal(await queueCountFor(webKey('ZT-LST222')), 1);
	assert.equal(lostWeb.orders.get('ZT-LST222')?.state, 'PREPARING');
	assert.equal(lostWeb.orders.get('ZT-LST222')?.queueNumber, lostFirst.nomor_harian);

	const outletWeb = fakeWeb([outlet]);
	const outletDeps = { fetchImpl: outletWeb.fetchImpl };
	const outletKey = webKey(outlet.id);
	await assert.rejects(acceptWebOrder(platform, samarinda, session, outlet.id, outletDeps), {
		status: 409
	});
	await assert.rejects(
		acceptWebOrder(platform, samarinda, session, outlet.id, {
			...outletDeps,
			verifiedKioskPayTotal: outlet.total + 1
		}),
		{ status: 409 }
	);
	assert.equal(await queueCountFor(outletKey), 0);
	assert.equal(outletWeb.orders.get(outlet.id)?.state, 'AWAITING_CASHIER');
	const verifiedOutlet = { ...outletDeps, verifiedKioskPayTotal: outlet.total };
	const routeSession = { ...kasirSession, branch: 'samarinda' };
	const acceptOutletRequest = (
		authSession: unknown,
		amount?: number | string,
		bodyOverride?: string | ArrayBuffer
	) =>
		acceptWebOrderRoute({
			locals: { authSession },
			params: { id: outlet.id },
			platform,
			request: new Request(`https://pos.test/api/antrean/web/${outlet.id}/terima`, {
				method: 'POST',
				...(amount !== undefined || bodyOverride !== undefined
					? { headers: { 'content-type': 'application/json' } }
					: {}),
				body:
					bodyOverride ??
					(amount === undefined ? '' : JSON.stringify({ verifiedKioskPayTotal: amount }))
			})
		} as never);
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = outletWeb.fetchImpl as typeof fetch;
		await assert.rejects(async () => acceptOutletRequest(null, outlet.total), { status: 401 });
		await assert.rejects(
			async () => acceptOutletRequest({ ...routeSession, role: 'viewer' }, outlet.total),
			{ status: 403 }
		);
		await assert.rejects(async () => acceptOutletRequest(routeSession, String(outlet.total)), {
			status: 400
		});
		await assert.rejects(async () => acceptOutletRequest(routeSession), { status: 409 });
		await assert.rejects(
			async () =>
				acceptOutletRequest(routeSession, undefined, new Uint8Array([0xef, 0xbb, 0xbf]).buffer),
			{ status: 400 }
		);
		await assert.rejects(async () => acceptOutletRequest(routeSession, outlet.total), {
			status: 409
		});
		await db
			.prepare(
				`INSERT INTO sesi_toko (id, cabang_id, kas_awal, waktu_buka, is_active)
				 VALUES ('kiosk-qr-open', 'samarinda', 0, '2026-12-01T00:00:00Z', 1)`
			)
			.run();
		const response = await acceptOutletRequest(routeSession, outlet.total);
		const { data } = (await response.json()) as {
			data: { idempotent: boolean; webSynced: boolean };
		};
		assert.equal(response.status, 200);
		assert.equal(data.idempotent, false);
		assert.equal(data.webSynced, true);
	} finally {
		globalThis.fetch = originalFetch;
		await db
			.prepare(
				"UPDATE sesi_toko SET is_active = 0 WHERE id = 'kiosk-qr-open' AND cabang_id = 'samarinda'"
			)
			.run();
	}
	assert.equal(
		(await acceptWebOrder(platform, samarinda, session, outlet.id, verifiedOutlet)).idempotent,
		true
	);
	assert.equal(await queueCountFor(outletKey), 1);

	// Menu publik: hanya produk aktif, harga dari POS, stok habis (bila dilacak) = tidak tersedia.
	await db.batch([
		db.prepare(
			`INSERT INTO produk (id, cabang_id, nama, harga, harga_jumbo, stok, lacak_stok, lacak_bahan, is_active, kategori_id)
			 VALUES ('p-m1', 'samarinda', 'Jus Menu Habis', 18000, 26000, 0, 1, 0, 1, 'local-menu'),
			        ('p-m2', 'samarinda', 'Jus Menu Nonaktif', 12000, NULL, 0, 0, 0, 0, NULL),
			        ('p-m2-lama', 'samarinda', 'jus  tanpa kategori', 9000, NULL, 0, 0, 0, 0, NULL), ('p-m2-hapus', 'samarinda', 'Jus Menu Dihapus', 9000, NULL, 0, 0, 0, 0, NULL),
			        ('p-m3', 'berau', 'Jus Berau', 15000, NULL, 0, 0, 0, 1, NULL),
			        ('p-m4', 'samarinda', 'Jus Tanpa Kategori', 15000, NULL, 0, 0, 0, 1, 'other-menu'),
			        ('p-m5', 'balikpapan', 'Jus Balikpapan', 16000, NULL, 0, 0, 0, 1, NULL),
			        ('p-last', 'samarinda', 'Jus Terakhir', 15000, NULL, 1, 1, 0, 1, NULL)`
		),
		db.prepare(`INSERT INTO kategori (id, cabang_id, nama, is_active)
		 VALUES ('local-menu', 'samarinda', 'Camilan', 1), ('other-menu', 'berau', 'Kategori Berau', 1)`)
	]);
	await db
		.prepare("UPDATE produk SET gambar = ? WHERE id = 'p-m1'")
		.bind('/api/upload?key=produk%2Fsamarinda%2Faabb.webp')
		.run();
	await db
		.prepare("UPDATE produk SET gambar = ? WHERE id = 'p-m4'")
		.bind('/api/upload?key=produk%2Fberau%2Faabb.webp')
		.run();
	await db.prepare("UPDATE produk SET tipe = 'dihapus' WHERE id = 'p-m2-hapus'").run();
	const menu = await loadPublicMenu(platform, 'juanda');
	assert.equal(menu.outletId, 'juanda');
	const habis = menu.items.find((item) => item.name === 'Jus Menu Habis');
	assert.deepEqual(habis, {
		id: 'p-m1',
		category: 'Camilan',
		imageKey: 'produk/samarinda/aabb.webp',
		name: 'Jus Menu Habis',
		price: 18000,
		jumboPrice: 26000,
		availableQty: 0,
		available: false
	});
	assert.equal(menu.items.find((item) => item.id === 'p-last')?.availableQty, 1);
	assert.equal(menu.items.find((item) => item.id === 'p-m4')?.availableQty, undefined);
	assert.equal(menu.items.find((item) => item.id === 'p-m4')?.category, null);
	assert.equal(menu.items.find((item) => item.id === 'p-m4')?.imageKey, undefined);
	assert.ok(menu.items.find((item) => item.name === 'Jus  Web')?.available);
	assert.equal(menu.items.find((item) => item.name === 'Jus  Web')?.jumboPrice, null);
	assert.deepEqual(
		menu.items.filter((item) => item.id.startsWith('p-m2')).map((i) => [i.id, i.available]),
		[['p-m2', false]],
		'menu habis tampil terkunci; yang terhapus atau senama dengan menu aktif tidak dikirim'
	);
	assert.equal(
		menu.items.some((item) => item.name === 'Jus Berau'),
		false,
		'tidak bocor lintas cabang'
	);

	return { concOther };
}
