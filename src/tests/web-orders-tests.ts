import assert from 'node:assert/strict';
import { branchContext } from '../lib/server/branchResolver';
import { CheckoutDomainError } from '../lib/server/checkout/utils';
import { listOrderQueue, transitionOrderPreparation } from '../lib/server/orderQueue/useCase';
import { writeStockPolicy } from '../lib/server/stock/stockPolicy';
import {
	readWebOrdersConfig,
	parseWebOrder,
	notifyMenuChanged
} from '../lib/server/webOrders/client';
import { outletForBranch, webKey, webOrderIdFromKey } from '../lib/server/webOrders/mapping';
import {
	acceptWebOrder,
	listWebOrdersForBranch,
	rejectWebOrder,
	syncWebOrderProgress
} from '../lib/server/webOrders/useCase';
import { WebOrderError } from '../lib/server/webOrders/types';
import { loadPublicMenu } from '../lib/server/webOrders/publicMenu';
import { GET as MenuGet } from '../routes/api/public/menu/+server';
import { POST as notify } from '../routes/api/public/web-orders/notify/+server';
import { createTestD1 } from './helpers/testD1';

const TOKEN = 'web-orders-test-token-24-chars-min';
const { db, close } = await createTestD1();
const samarinda = branchContext('samarinda');
const session = { userId: 'owner-web', username: 'owner', role: 'pemilik' };
const kasirSession = { userId: 'kasir-web', username: 'kasir', role: 'kasir' };
const env = {
	DB_SAMARINDA_GROUP: db,
	POS_PRICE_SIGNING_KEY: 'web-orders-test-key-32-bytes-minimum',
	POS_PRICE_SIGNING_KEY_ID: 'test',
	WEB_ORDERS_URL: 'https://pesan.example.test',
	WEB_ORDERS_TOKEN: TOKEN
};
const platform = { env } as unknown as App.Platform;

for (const branch of ['samarinda', 'berau', 'balikpapan'] as const) {
	let pending: Promise<unknown> | undefined;
	const calls: [string, RequestInit?][] = [];
	const send = async (url: string, init?: RequestInit) => {
		calls.push([url, init]);
		return new Response(null, { status: 204 });
	};
	notifyMenuChanged(undefined, branch, send);
	assert.equal(calls.length, 0);
	notifyMenuChanged(
		{
			...platform,
			context: {
				waitUntil: (task) => {
					pending = task;
				}
			}
		},
		branch,
		send
	);
	assert.ok(pending);
	await pending;
	assert.equal(calls.length, 1);
	const [url, init] = calls[0];
	assert.equal(url, env.WEB_ORDERS_URL + '/api/pos/menu?outlet=' + outletForBranch(branch));
	assert.equal(init?.method, 'POST');
	assert.equal(
		init?.redirect,
		'manual',
		'Sinyal menu harus menolak pengalihan di Cloudflare Workers'
	);
	assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + TOKEN);
	assert.equal(init?.body, undefined);
}

/** Situs pesan palsu: menyimpan pesanan dan status, menerapkan aturan perpindahan sederhana. */
function fakeWeb(initial: Array<Record<string, unknown>>) {
	const orders = new Map(initial.map((order) => [String(order.id), { ...order }]));
	const calls: string[] = [];
	const order = ['AWAITING_CASHIER', 'CONFIRMED', 'PREPARING', 'READY'];
	let down = false;
	const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
		if (down) throw new Error('jaringan mati');
		const headers = init?.headers as Record<string, string>;
		if (headers.authorization !== `Bearer ${TOKEN}`) return new Response('{}', { status: 401 });
		const url = new URL(input);
		if (url.pathname === '/api/pos/orders') {
			const waiting = [...orders.values()].filter(
				(o) => o.state === 'AWAITING_CASHIER' || o.state === 'PAID'
			);
			const reconcile = [...orders.values()]
				.filter((o) => o.state === 'CONFIRMED' || o.state === 'PREPARING')
				.map(({ id, outletId, state }) => ({ id, outletId, state }));
			return Response.json({
				outletId: url.searchParams.get('outlet'),
				orders: waiting,
				reconcile
			});
		}
		const match = /\/api\/pos\/orders\/([^/]+)\/state$/.exec(url.pathname);
		if (match) {
			const body = JSON.parse(String(init?.body)) as { to: string; queueNumber?: number };
			const target = orders.get(match[1]);
			if (!target) return new Response('{}', { status: 404 });
			calls.push(`${match[1]}:${body.to}`);
			const from = String(target.state);
			const legal =
				body.to === 'CANCELLED'
					? from === 'AWAITING_CASHIER'
					: from === 'PAID'
						? body.to === 'CONFIRMED'
						: order.indexOf(body.to) === order.indexOf(from) + 1;
			if (!legal) return new Response('{}', { status: 409 });
			target.state = body.to;
			if (body.to === 'CONFIRMED') target.queueNumber = body.queueNumber;
			return Response.json({ ok: true });
		}
		return new Response('{}', { status: 404 });
	};
	return { fetchImpl, orders, calls, setDown: (value: boolean) => (down = value) };
}

function webOrder(id: string, overrides: Record<string, unknown> = {}) {
	return {
		id,
		outletId: 'juanda',
		state: 'AWAITING_CASHIER',
		name: 'Haura',
		pickupNote: 'jam 3',
		note: null,
		total: 15000,
		uniqueCode: 37,
		payTotal: 15037,
		createdAt: 1,
		items: [
			{
				menuItemId: 'm1',
				name: 'Jus Web',
				qty: 1,
				unitPrice: 15000,
				size: 'REG',
				sweet: 'LESS',
				ice: 'NONE'
			}
		],
		...overrides
	};
}

try {
	// Konfigurasi: tertutup bila tidak lengkap atau tidak HTTPS.
	assert.equal(readWebOrdersConfig(undefined), null);
	assert.equal(
		readWebOrdersConfig({ WEB_ORDERS_URL: 'https://a.test', WEB_ORDERS_TOKEN: 'pendek' }),
		null
	);
	assert.equal(
		readWebOrdersConfig({ WEB_ORDERS_URL: 'http://a.test', WEB_ORDERS_TOKEN: TOKEN }),
		null,
		'token tidak boleh lewat HTTP'
	);
	assert.ok(
		readWebOrdersConfig({ WEB_ORDERS_URL: 'http://localhost:5173', WEB_ORDERS_TOKEN: TOKEN })
	);
	assert.deepEqual((['samarinda', 'berau', 'balikpapan'] as const).map(outletForBranch), [
		'juanda',
		'merah-delima',
		'kutilang'
	]);
	assert.equal(webOrderIdFromKey(webKey('ZT-ABC234')), 'ZT-ABC234');
	assert.equal(webOrderIdFromKey('antrean-1'), null);

	// Parser membuang data yang tidak konsisten (nominal tidak sama dengan total + kode unik).
	assert.equal(parseWebOrder(webOrder('ZT-ABC234', { payTotal: 15000 })), null);
	assert.equal(parseWebOrder(webOrder('bukan-kode')), null);
	assert.ok(parseWebOrder(webOrder('ZT-ABC234')));
	const paid = webOrder('ZT-PSP222', { state: 'PAID', uniqueCode: 0, payTotal: 15000 });
	assert.ok(parseWebOrder(paid));
	assert.equal(parseWebOrder({ ...paid, uniqueCode: null }), null);
	assert.equal(parseWebOrder({ ...paid, state: 'AWAITING_CASHIER' }), null);
	assert.equal(parseWebOrder({ ...paid, uniqueCode: 1, payTotal: 15001 }), null);

	// Produk di POS; "jus web" sengaja beda huruf besar agar pencocokan nama tidak sensitif.
	await db
		.prepare(
			`INSERT INTO produk (id, cabang_id, nama, harga, stok, lacak_stok, lacak_bahan, is_active)
			 VALUES ('p-web', 'samarinda', 'Jus  Web', 15000, 0, 0, 0, 1)`
		)
		.run();

	// Cabang tanpa pasangan atau tanpa konfigurasi: pesanan web nonaktif, bukan error.
	const off = await listWebOrdersForBranch({ env: {} } as unknown as App.Platform, samarinda);
	assert.deepEqual(off, { enabled: false, unavailable: false, orders: [] });
	await assert.rejects(
		acceptWebOrder({ env: {} } as unknown as App.Platform, samarinda, session, 'ZT-ABC234'),
		(e: unknown) => e instanceof WebOrderError && e.status === 503
	);

	// Daftar: pesanan menunggu tampil, TIDAK masuk buku kas.
	const web = fakeWeb([webOrder('ZT-ABC234')]);
	const listed = await listWebOrdersForBranch(platform, samarinda, { fetchImpl: web.fetchImpl });
	assert.equal(listed.orders.length, 1);
	assert.equal(listed.orders[0].payTotal, 15037);
	const before = await db.prepare(`SELECT COUNT(*) AS n FROM buku_kas`).first<{ n: number }>();
	assert.equal(before?.n, 0, 'pesanan menunggu bukan penjualan');

	// Situs mati: daftar kosong bertanda unavailable, tidak melempar.
	web.setDown(true);
	const down = await listWebOrdersForBranch(platform, samarinda, { fetchImpl: web.fetchImpl });
	assert.deepEqual([down.enabled, down.unavailable, down.orders.length], [true, true, 0]);
	await assert.rejects(
		acceptWebOrder(platform, samarinda, session, 'ZT-ABC234', { fetchImpl: web.fetchImpl }),
		(e: unknown) => e instanceof WebOrderError && e.status === 502
	);
	web.setDown(false);

	// Kasir saat toko belum dibuka: aturan checkout POS berlaku, pesanan web tidak menembusnya.
	await assert.rejects(
		acceptWebOrder(platform, samarinda, kasirSession, 'ZT-ABC234', { fetchImpl: web.fetchImpl }),
		(e: unknown) => e instanceof CheckoutDomainError && e.status >= 400 && e.status < 500
	);
	assert.equal(web.orders.get('ZT-ABC234')?.state, 'AWAITING_CASHIER');

	// Terima: checkout QRIS nyata, kartu langsung di Diproses, omzet = harga menu (tanpa kode unik).
	const accepted = await acceptWebOrder(platform, samarinda, session, 'ZT-ABC234', {
		fetchImpl: web.fetchImpl
	});
	assert.equal(accepted.idempotent, false);
	assert.equal(accepted.webSynced, true);
	assert.equal(web.orders.get('ZT-ABC234')?.state, 'PREPARING');
	assert.ok(accepted.nomor_harian && accepted.nomor_harian > 0);
	assert.equal(web.orders.get('ZT-ABC234')?.queueNumber, accepted.nomor_harian);
	const row = await db
		.prepare(
			`SELECT nominal, metode_bayar, nama_pelanggan, preparation_started_at FROM buku_kas
			 WHERE cabang_id = 'samarinda' AND idempotency_key = ?`
		)
		.bind(webKey('ZT-ABC234'))
		.first<{
			nominal: number;
			metode_bayar: string;
			nama_pelanggan: string;
			preparation_started_at: string | null;
		}>();
	assert.equal(row?.nominal, 15000, 'omzet memakai harga menu');
	assert.equal(row?.metode_bayar, 'non-tunai');
	assert.match(row?.nama_pelanggan ?? '', /ZT-ABC234/);
	assert.ok(row?.preparation_started_at);
	const processing = await listOrderQueue(db, samarinda, { state: 'processing', limit: 50 });
	assert.ok(processing.items.some((item) => item.idempotency_key === webKey('ZT-ABC234')));
	const detail = await db
		.prepare(
			`SELECT gula, es, catatan FROM transaksi_kasir
			 WHERE buku_kas_id IN (SELECT id FROM buku_kas WHERE idempotency_key = ?)`
		)
		.bind(webKey('ZT-ABC234'))
		.first<{ gula: string | null; es: string | null; catatan: string | null }>();
	assert.ok(detail, 'baris item penjualan harus ada');
	assert.equal(detail.gula, 'less');
	assert.equal(detail.es, 'no');
	assert.match(detail.catatan ?? '', /jam 3/);

	// Terima ulang (perangkat lain / ketuk ganda): idempoten, tidak ada penjualan kedua.
	const again = await acceptWebOrder(platform, samarinda, session, 'ZT-ABC234', {
		fetchImpl: web.fetchImpl
	});
	assert.equal(again.idempotent, true);
	const count = await db
		.prepare(`SELECT COUNT(*) AS n FROM buku_kas WHERE idempotency_key = ?`)
		.bind(webKey('ZT-ABC234'))
		.first<{ n: number }>();
	assert.equal(count?.n, 1);

	// The first transition reached the web but PREPARING did not. Polling repairs the
	// missing transition without returning an accepted order to the cashier.
	const repairs: Promise<unknown>[] = [];
	const pollingPlatform = {
		env,
		context: { waitUntil: (promise: Promise<unknown>) => repairs.push(promise) }
	} as unknown as App.Platform;
	const confirmed = fakeWeb([
		webOrder('ZT-ABC234', { state: 'CONFIRMED' }),
		webOrder('ZT-OTH333', { state: 'CONFIRMED', outletId: 'merah-delima' })
	]);
	const reconciling = await listWebOrdersForBranch(pollingPlatform, samarinda, {
		fetchImpl: confirmed.fetchImpl
	});
	await Promise.all(repairs);
	assert.deepEqual(reconciling.orders, []);
	assert.equal(confirmed.orders.get('ZT-ABC234')?.state, 'PREPARING');
	assert.deepEqual(confirmed.calls, ['ZT-ABC234:PREPARING']);
	await listWebOrdersForBranch(pollingPlatform, samarinda, { fetchImpl: confirmed.fetchImpl });
	await Promise.all(repairs);
	assert.deepEqual(confirmed.calls, ['ZT-ABC234:PREPARING'], 'no duplicate status notification');

	// READY may fail after PREPARING was already removed from the waiting list.
	await transitionOrderPreparation(db, samarinda, session, {
		idempotency_key: webKey('ZT-ABC234'),
		target: 'done',
		expected_revision: processing.items.find(
			(item) => item.idempotency_key === webKey('ZT-ABC234')
		)!.preparation_revision
	});
	await listWebOrdersForBranch(pollingPlatform, samarinda, {
		fetchImpl: (url, init) =>
			init?.method === 'POST'
				? Promise.resolve(new Response(null, { status: 503 }))
				: confirmed.fetchImpl(url, init)
	});
	await Promise.all(repairs);
	assert.equal(confirmed.orders.get('ZT-ABC234')?.state, 'PREPARING');
	await listWebOrdersForBranch(pollingPlatform, samarinda, { fetchImpl: confirmed.fetchImpl });
	await Promise.all(repairs);
	assert.deepEqual(confirmed.calls, ['ZT-ABC234:PREPARING', 'ZT-ABC234:READY']);
	assert.equal(confirmed.orders.get('ZT-OTH333')?.state, 'CONFIRMED');

	const paidWeb = fakeWeb([paid]);
	await assert.rejects(
		rejectWebOrder(platform, samarinda, 'ZT-PSP222', { fetchImpl: paidWeb.fetchImpl }),
		(error: unknown) => error instanceof WebOrderError && error.status === 409
	);
	assert.equal(paidWeb.calls.length, 0);
	const acceptedPayment = await acceptWebOrder(platform, samarinda, session, 'ZT-PSP222', {
		fetchImpl: paidWeb.fetchImpl
	});
	assert.ok(acceptedPayment.webSynced);
	assert.equal(paidWeb.orders.get('ZT-PSP222')?.state, 'PREPARING');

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

	// Menu publik: hanya produk aktif, harga dari POS, stok habis (bila dilacak) = tidak tersedia.
	await db.batch([
		db.prepare(
			`INSERT INTO produk (id, cabang_id, nama, harga, harga_jumbo, stok, lacak_stok, lacak_bahan, is_active, kategori_id)
			 VALUES ('p-m1', 'samarinda', 'Jus Menu Habis', 18000, 26000, 0, 1, 0, 1, 'local-menu'),
			        ('p-m2', 'samarinda', 'Jus Menu Nonaktif', 12000, NULL, 0, 0, 0, 0, NULL),
			        ('p-m3', 'berau', 'Jus Berau', 15000, NULL, 0, 0, 0, 1, NULL),
			        ('p-m4', 'samarinda', 'Jus Tanpa Kategori', 15000, NULL, 0, 0, 0, 1, 'other-menu'),
			        ('p-m5', 'balikpapan', 'Jus Balikpapan', 16000, NULL, 0, 0, 0, 1, NULL)`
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
		available: false
	});
	assert.equal(menu.items.find((item) => item.id === 'p-m4')?.category, null);
	assert.equal(menu.items.find((item) => item.id === 'p-m4')?.imageKey, undefined);
	assert.ok(menu.items.find((item) => item.name === 'Jus  Web')?.available);
	assert.equal(menu.items.find((item) => item.name === 'Jus  Web')?.jumboPrice, null);
	assert.equal(
		menu.items.some((item) => item.name === 'Jus Menu Nonaktif'),
		false
	);
	assert.equal(
		menu.items.some((item) => item.name === 'Jus Berau'),
		false,
		'tidak bocor lintas cabang'
	);
	await assert.rejects(
		loadPublicMenu(platform, 'outlet-asing'),
		(e: unknown) => e instanceof WebOrderError && e.status === 404
	);
	// Endpoint: tanpa token, token salah, dan token benar.
	const menuPlatform = {
		env: {
			WEB_ORDERS_TOKEN: TOKEN,
			DB_SAMARINDA_GROUP: db,
			DB_BERAU_GROUP: db,
			DB_BALIKPAPAN_GROUP: db
		}
	} as unknown as App.Platform;
	const notifications: unknown[] = [];
	const notifyPlatform = {
		env: {
			WEB_ORDERS_TOKEN: TOKEN,
			BRANCH_ACCOUNT_IDENTITY: 'samarinda',
			REALTIME_HUB: {
				idFromName: (branch: string) => branch,
				get: (branch: string) => ({
					fetch: async (request: Request) => {
						notifications.push({ branch, payload: await request.json() });
						return new Response(null, { status: 204 });
					}
				})
			}
		}
	} as unknown as App.Platform;
	const signal = async (query: string, authorization?: string, body?: string) => {
		const url = new URL('https://pos.test/api/public/web-orders/notify?' + query);
		const request = new Request(url, {
			method: 'POST',
			body,
			headers: authorization ? { authorization } : {}
		});
		return notify({ request, url, platform: notifyPlatform } as never);
	};
	const bearer = 'Bearer ' + TOKEN;
	await assert.rejects(signal('outlet=juanda'), { status: 401 });
	await assert.rejects(signal('outlet=juanda', 'Bearer invalid'), { status: 401 });
	await assert.rejects(signal('outlet=juanda', bearer, '{}'), { status: 400 });
	await assert.rejects(signal('outlet=juanda&outlet=juanda', bearer), { status: 400 });
	await assert.rejects(signal('outlet=merah-delima', bearer), { status: 404 });
	await assert.rejects(signal('outlet=unknown', bearer), { status: 404 });
	assert.equal(notifications.length, 0);
	assert.equal((await signal('outlet=juanda', bearer)).status, 204);
	assert.equal(notifications.length, 1);
	const notificationUrl = new URL('https://pos.test/api/public/web-orders/notify?outlet=juanda');
	const streamed = (body: string) =>
		notify({
			request: new Request(notificationUrl, {
				method: 'POST',
				headers: { authorization: bearer, 'content-length': '0' },
				body
			}),
			url: notificationUrl,
			platform: notifyPlatform
		} as never);
	assert.equal((await streamed('')).status, 204);
	await assert.rejects(
		Promise.resolve().then(() => streamed('unexpected')),
		{ status: 400 }
	);
	assert.equal(notifications.length, 2);
	const [published] = notifications as { branch: string; payload: Record<string, unknown> }[];
	assert.equal(published.branch, 'samarinda');
	assert.deepEqual(published.payload, {
		branch_id: 'samarinda',
		table: 'web_orders',
		action: 'sync',
		changed_at: published.payload.changed_at
	});
	const callMenu = async (outlet: string, authorization?: string, binding = menuPlatform) =>
		MenuGet({
			request: new Request(`https://pos.test/api/public/menu?outlet=${outlet}`, {
				headers: authorization ? { authorization } : {}
			}),
			url: new URL(`https://pos.test/api/public/menu?outlet=${outlet}`),
			platform: binding
		} as never);
	await assert.rejects(callMenu('juanda'), { status: 401 });
	await assert.rejects(callMenu('juanda', 'Bearer salah-salah'), { status: 401 });
	await assert.rejects(callMenu('outlet-asing', `Bearer ${TOKEN}`), { status: 404 });
	await assert.rejects(callMenu('juanda', `Bearer ${TOKEN}`, { env: {} } as App.Platform), {
		status: 503
	});
	for (const [outlet, productId] of [
		['juanda', 'p-m1'],
		['merah-delima', 'p-m3'],
		['kutilang', 'p-m5']
	]) {
		const response = await callMenu(outlet, `Bearer ${TOKEN}`);
		assert.equal(response.status, 200);
		const result = (await response.json()) as Awaited<ReturnType<typeof loadPublicMenu>>;
		assert.equal(result.outletId, outlet);
		assert.ok(result.items.some((item) => item.id === productId));
	}
	assert.deepEqual(await listWebOrdersForBranch(menuPlatform, samarinda), {
		enabled: false,
		unavailable: false,
		orders: []
	});

	const { policy: ignoredPolicy } = await writeStockPolicy(db, samarinda, {
		mode: 'ignored',
		expectedRevision: 0,
		actor: session,
		now: '2026-12-01T00:00:00.000Z'
	});
	const dbPolicyMenu = await loadPublicMenu(menuPlatform, 'juanda');
	assert.ok(dbPolicyMenu.items.find((item) => item.id === 'p-m1')?.available);

	// Once a branch is fenced, POS must use the durable coordinator even before D1 projection.
	await db.prepare("INSERT INTO kiosk_shift_cutover (cabang_id) VALUES ('samarinda')").run();
	let coordinatorMode: 'tracked' | 'ignored' = 'tracked';
	const coordinatedPlatform = {
		env: {
			...menuPlatform.env,
			REALTIME_HUB: {
				idFromName(name: string) {
					assert.equal(name, 'cashier:samarinda');
					return name;
				},
				get() {
					return {
						fetch: async (request: Request) => {
							assert.equal(new URL(request.url).pathname, '/owner/stock-policy');
							assert.deepEqual(await request.json(), { branch: 'samarinda' });
							return Response.json({ policy: { ...ignoredPolicy, mode: coordinatorMode } });
						}
					};
				}
			}
		}
	} as unknown as App.Platform;
	assert.equal(
		(await loadPublicMenu(coordinatedPlatform, 'juanda')).items.find((item) => item.id === 'p-m1')
			?.available,
		false
	);
	coordinatorMode = 'ignored';
	assert.ok(
		(await loadPublicMenu(coordinatedPlatform, 'juanda')).items.find((item) => item.id === 'p-m1')
			?.available
	);
	await assert.rejects(callMenu('juanda', `Bearer ${TOKEN}`), { status: 503 });

	const webKiosk = fakeWeb([
		webOrder('ZT-KSK222', {
			items: [
				{
					menuItemId: 'm1',
					posProductId: 'p-web',
					name: 'Nama sebelum diganti',
					qty: 1,
					unitPrice: 15000
				}
			]
		}),
		webOrder('ZT-REJ333'),
		webOrder('ZT-OTH222', { outletId: 'merah-delima' })
	]);
	let kioskRecorded = false;
	const kioskRejected = new Set<string>();
	let commits = 0;
	const pendingSyncs: Promise<unknown>[] = [];
	const routed = {
		context: {
			waitUntil: (promise: Promise<unknown>) => {
				pendingSyncs.push(promise);
			}
		},
		env: {
			...env,
			REALTIME_HUB: {
				idFromName: (name: string) => {
					assert.equal(name, 'cashier:samarinda');
					return name;
				},
				get: () => ({
					fetch: async (request: Request) => {
						assert.equal(request.url, 'https://cashier.internal/web-order/command');
						const { branch, input } = (await request.json()) as {
							branch: string;
							input: {
								action: string;
								orderId: string;
								actorId?: string;
								total?: number;
								lines?: unknown[];
							};
						};
						assert.equal(branch, 'samarinda');
						if (input.orderId === 'ZT-REJ333') {
							if (input.action === 'reject') {
								kioskRejected.add(input.orderId);
								return Response.json({ status: 'rejected' });
							}
							return Response.json({
								status: kioskRejected.has(input.orderId) ? 'rejected' : 'waiting'
							});
						}
						if (input.orderId !== 'ZT-KSK222') return Response.json({ status: 'waiting' });
						if (kioskRecorded) return Response.json({ status: 'replayed', orderNumber: 7 });
						if (input.action === 'inspect') return Response.json({ status: 'waiting' });
						assert.equal(input.action, 'accept');
						assert.equal(input.actorId, session.userId);
						assert.equal(input.total, 15000);
						assert.equal(input.lines?.length, 1);
						assert.equal((input.lines?.[0] as { productId?: string })?.productId, 'p-web');
						kioskRecorded = true;
						commits++;
						return Response.json({ status: 'recorded', orderNumber: 7 });
					}
				})
			}
		}
	} as unknown as App.Platform;
	const beforeKiosk = await listWebOrdersForBranch(routed, samarinda, {
		fetchImpl: webKiosk.fetchImpl
	});
	assert.deepEqual(
		beforeKiosk.orders.map(({ id }) => id),
		['ZT-KSK222', 'ZT-REJ333']
	);
	const disconnected = await acceptWebOrder(routed, samarinda, session, 'ZT-KSK222', {
		fetchImpl: async (input, init) =>
			init?.method === 'POST'
				? new Response(null, { status: 503 })
				: webKiosk.fetchImpl(input, init)
	});
	assert.deepEqual(disconnected, { nomor_harian: 7, idempotent: false, webSynced: false });
	// While web still shows ZT-KSK222 awaiting cashier (sync failed), rejecting must fail 409 via DO.
	await assert.rejects(
		rejectWebOrder(routed, samarinda, 'ZT-KSK222', { fetchImpl: webKiosk.fetchImpl }),
		(error: unknown) => error instanceof WebOrderError && error.status === 409
	);
	// Reject succeeds in DO, then web HTTP sync fails transiently: polling must reconcile CANCELLED.
	await assert.rejects(
		rejectWebOrder(routed, samarinda, 'ZT-REJ333', {
			fetchImpl: async (input, init) =>
				init?.method === 'POST'
					? new Response(null, { status: 503 })
					: webKiosk.fetchImpl(input, init)
		}),
		(error: unknown) => error instanceof WebOrderError && error.status === 502
	);
	assert.equal(webKiosk.orders.get('ZT-REJ333')?.state, 'AWAITING_CASHIER');
	const afterDisconnectList = await listWebOrdersForBranch(routed, samarinda, {
		fetchImpl: webKiosk.fetchImpl
	});
	assert.deepEqual(
		afterDisconnectList.orders,
		[],
		'DO committed/rejected orders hidden from waiting'
	);
	await Promise.all(pendingSyncs);
	assert.equal(webKiosk.orders.get('ZT-REJ333')?.state, 'CANCELLED');
	assert.equal(webKiosk.orders.get('ZT-KSK222')?.state, 'PREPARING');
	assert.equal(webKiosk.orders.get('ZT-KSK222')?.queueNumber, 7);
	const recovered = await acceptWebOrder(routed, samarinda, kasirSession, 'ZT-KSK222', {
		fetchImpl: webKiosk.fetchImpl
	});
	assert.deepEqual(recovered, { nomor_harian: 7, idempotent: true, webSynced: true });
	assert.equal(commits, 1);
	// A missed PREPARING update must not strand the customer at CONFIRMED.
	const webSnapshot = webKiosk.orders.get('ZT-KSK222')!;
	webSnapshot.state = 'CONFIRMED';
	await syncWebOrderProgress(routed, samarinda, 'kiosk:web:ZT-KSK222', 'done', {
		fetchImpl: webKiosk.fetchImpl
	});
	assert.equal(webKiosk.orders.get('ZT-KSK222')?.state, 'READY');
	assert.equal(
		await db
			.prepare(
				"SELECT COUNT(*) AS n FROM buku_kas WHERE cabang_id='samarinda' AND idempotency_key IN ('web-ZT-KSK222','kiosk:web:ZT-KSK222')"
			)
			.first('n'),
		0,
		'no fallback D1 checkout'
	);

	console.log('web-orders-tests: kontrak pesanan web lulus');
} finally {
	await close();
}
process.exit(0);
