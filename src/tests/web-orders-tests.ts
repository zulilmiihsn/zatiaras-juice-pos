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
	reviewGroupOrder,
	syncWebOrderProgress
} from '../lib/server/webOrders/useCase';
import { WebOrderError } from '../lib/server/webOrders/types';
import { loadPublicMenu } from '../lib/server/webOrders/publicMenu';
import { GET as MenuGet } from '../routes/api/public/menu/+server';
import { POST as notify } from '../routes/api/public/web-orders/notify/+server';
import { POST as acceptWebOrderRoute } from '../routes/api/antrean/web/[id]/terima/+server';
import { createTestD1 } from './helpers/testD1';
import {
	checkWebItemParser,
	checkWebContacts,
	checkWebOptionsD1,
	checkWebOrderOptions,
	seedWebOrderOptions
} from './helpers/webOrderOptions';
import { runRealKioskAndContractChecks } from './helpers/webOrderKioskChecks';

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
				(o) =>
					o.state === 'AWAITING_CASHIER' || o.state === 'PAID' || o.state === 'PENDING_APPROVAL'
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
			const body = JSON.parse(String(init?.body)) as {
				outletId: string;
				to: string;
				queueNumber?: number;
			};
			const target = orders.get(match[1]);
			if (!target || body.outletId !== target.outletId) return new Response('{}', { status: 404 });
			calls.push(`${match[1]}:${body.to}`);
			const from = String(target.state);
			if (body.to === 'APPROVED' || body.to === 'REJECTED') {
				if (from !== 'PENDING_APPROVAL') return new Response('{}', { status: 409 });
				target.state = body.to === 'APPROVED' ? 'AWAITING_PAYMENT' : 'CANCELLED';
				return Response.json({ ok: true });
			}
			const legal =
				body.to === 'CANCELLED'
					? from === 'AWAITING_CASHIER'
					: from === 'PAID'
						? body.to === 'CONFIRMED'
						: order.indexOf(body.to) === order.indexOf(from) + 1;
			if (!legal) {
				if (
					order.indexOf(body.to) > 0 &&
					order.indexOf(from) >= order.indexOf(body.to) &&
					(body.queueNumber === undefined || target.queueNumber === body.queueNumber)
				)
					return Response.json({ ok: true });
				return new Response('{}', { status: 409 });
			}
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

function groupOrder(id: string) {
	const order = webOrder(id);
	return {
		...order,
		state: 'PENDING_APPROVAL',
		uniqueCode: 0,
		payTotal: order.total,
		pickupNote: '18 Desember 2026, 15.00 WITA',
		group: { whatsapp: '6281234567890', pickupAt: 1797577200000 },
		items: order.items.map((item) => ({ ...item, posProductId: 'p-web' }))
	};
}

function outletOrder(id: string) {
	const order = webOrder(id);
	return {
		...order,
		channel: 'KIOSK',
		uniqueCode: 0,
		payTotal: order.total,
		items: order.items.map((item) => ({ ...item, posProductId: 'p-web' }))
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
	checkWebItemParser();
	assert.ok(parseWebOrder(webOrder('ZT-ABC234')));
	const contact = { whatsapp: '6281234567890' };
	assert.equal(parseWebOrder(webOrder('ZT-ABC234', contact))?.whatsapp, contact.whatsapp);
	assert.equal(parseWebOrder({ ...outletOrder('ZT-KSK234'), ...contact })?.whatsapp, undefined);
	assert.equal(parseWebOrder(webOrder('ZT-ABC234', { whatsapp: 'invalid' }))?.whatsapp, undefined);
	await checkWebContacts();
	const paid = webOrder('ZT-PSP222', { state: 'PAID', uniqueCode: 0, payTotal: 15000 });
	assert.ok(parseWebOrder(paid));
	assert.equal(parseWebOrder({ ...paid, uniqueCode: null }), null);
	assert.equal(parseWebOrder({ ...paid, state: 'AWAITING_CASHIER' }), null);
	assert.equal(parseWebOrder({ ...paid, uniqueCode: 1, payTotal: 15001 }), null);
	const outlet = outletOrder('ZT-OUT222');
	assert.equal(parseWebOrder(outlet)?.channel, 'KIOSK');
	assert.equal(parseWebOrder({ ...outlet, channel: 'UNKNOWN' }), null);
	assert.equal(parseWebOrder({ ...outlet, state: 'PAID' }), null);
	assert.equal(parseWebOrder({ ...outlet, uniqueCode: 1, payTotal: 15001 }), null);
	assert.equal(parseWebOrder({ ...outlet, payTotal: 15001 }), null);
	assert.equal(parseWebOrder({ ...outlet, items: paid.items }), null);
	const group = groupOrder('ZT-GRP222');
	assert.equal(parseWebOrder({ ...outlet, group: group.group }), null);
	assert.equal(parseWebOrder({ ...outlet, group: null }), null);
	assert.equal(parseWebOrder({ ...group, channel: 'KIOSK' }), null);
	assert.deepEqual(parseWebOrder(group)?.group, group.group);
	assert.equal(parseWebOrder({ ...group, group: undefined }), null);
	assert.equal(parseWebOrder({ ...group, uniqueCode: 1, payTotal: 15001 }), null);
	assert.equal(
		parseWebOrder({ ...group, items: Array.from({ length: 21 }, () => group.items[0]) }),
		null
	);
	assert.deepEqual(
		parseWebOrder({ ...group, group: { ...group.group, retryPayment: true } })?.group,
		{ ...group.group, retryPayment: true }
	);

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
	const originalRouteFetch = globalThis.fetch;
	let accepted: Awaited<ReturnType<typeof acceptWebOrder>>;
	try {
		globalThis.fetch = web.fetchImpl as typeof fetch;
		const response = await acceptWebOrderRoute({
			locals: { authSession: { ...session, branch: 'samarinda' } },
			params: { id: 'ZT-ABC234' },
			platform,
			// Workers can expose a bodyless POST as a zero-length stream.
			request: new Request('https://pos.test/api/antrean/web/ZT-ABC234/terima', {
				method: 'POST',
				body: ''
			})
		} as never);
		assert.equal(response.status, 200);
		accepted = ((await response.json()) as { data: Awaited<ReturnType<typeof acceptWebOrder>> })
			.data;
	} finally {
		globalThis.fetch = originalRouteFetch;
	}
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
	assert.equal(again.nomor_harian, accepted.nomor_harian);
	const conflict = await acceptWebOrder(platform, samarinda, session, 'ZT-ABC234', {
		fetchImpl: async (url, init) =>
			init?.method === 'POST'
				? Response.json({ error: 'illegal_transition' }, { status: 409 })
				: web.fetchImpl(url, init)
	});
	assert.equal(conflict.webSynced, false, 'a conflicting refund must not be reported as synced');
	const expired = outletOrder('ZT-LAT222');
	// Validation sees an open window, but the receipt clock is already past the deadline.
	const realNow = Date.now;
	const deadline = realNow() - 100;
	try {
		Date.now = () => deadline - 1;
		for (const order of [outletOrder('ZT-END222'), webOrder('ZT-END333')]) {
			await assert.rejects(
				acceptWebOrder(platform, samarinda, session, order.id, {
					verifiedKioskPayTotal: order.payTotal,
					fetchImpl: fakeWeb([{ ...order, expiresAt: deadline }]).fetchImpl
				}),
				{ status: 409, message: 'Waktu pembayaran pesanan sudah habis.' }
			);
			assert.equal(
				await db
					.prepare('SELECT id FROM buku_kas WHERE idempotency_key = ?')
					.bind(webKey(order.id))
					.first(),
				null
			);
		}
	} finally {
		Date.now = realNow;
	}
	await assert.rejects(
		acceptWebOrder(platform, samarinda, session, expired.id, {
			verifiedKioskPayTotal: expired.payTotal,
			fetchImpl: fakeWeb([{ ...expired, expiresAt: 1 }]).fetchImpl
		}),
		{ status: 409 }
	);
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
	const recoveredStates: string[] = [];
	await listWebOrdersForBranch(pollingPlatform, samarinda, {
		fetchImpl: async (_url, init) => {
			if (init?.method !== 'POST')
				return Response.json({
					outletId: 'juanda',
					orders: [],
					reconcile: [{ id: 'ZT-ABC234', outletId: 'juanda', state: 'EXPIRED' }]
				});
			const body = JSON.parse(String(init.body));
			if (body.to === 'CONFIRMED') {
				assert.equal(body.queueNumber, accepted.nomor_harian);
				assert.equal(body.sale.total, 15000);
				assert.ok(Number.isSafeInteger(body.sale.committedAt));
			}
			recoveredStates.push(body.to);
			return Response.json({ ok: true });
		}
	});
	await Promise.all(repairs);
	assert.deepEqual(recoveredStates, ['CONFIRMED', 'PREPARING']);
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

	const acceptOptions = (target: App.Platform) => (order: Record<string, unknown>) =>
		acceptWebOrder(target, samarinda, session, String(order.id), fakeWeb([order]));
	await seedWebOrderOptions(db);
	const optionsMenu = await loadPublicMenu(platform, 'juanda');
	assert.deepEqual(optionsMenu.items.find(({ id }) => id === 'p-options')?.addOns, [
		{ id: 'web-jelly', name: 'Jelly', price: 2000 },
		{ id: 'web-milk', name: 'Susu', price: 1000 }
	]);
	await checkWebOrderOptions('ZT-OPT222', acceptOptions(platform));
	await checkWebOptionsD1(db);

	const { policy: ignoredPolicy } = await writeStockPolicy(db, samarinda, {
		mode: 'ignored',
		expectedRevision: 0,
		actor: session,
		now: '2026-12-01T00:00:00.000Z'
	});
	const dbPolicyMenu = await loadPublicMenu(menuPlatform, 'juanda');
	assert.equal(dbPolicyMenu.items.find((item) => item.id === 'p-last')?.availableQty, undefined);
	assert.ok(dbPolicyMenu.items.find((item) => item.id === 'p-resep')?.available);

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
		{
			...outletOrder('ZT-KSK222'),
			items: [
				{
					menuItemId: 'm1',
					posProductId: 'p-web',
					name: 'Nama sebelum diganti',
					qty: 1,
					unitPrice: 15000
				}
			]
		},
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
						if (input.orderId.startsWith('ZT-GRP')) assert.equal(input.action, 'inspect');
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
	const groups = fakeWeb([group, groupOrder('ZT-GRP333')]);
	const groupDeps = { fetchImpl: groups.fetchImpl };
	assert.deepEqual(
		(await listWebOrdersForBranch(routed, samarinda, groupDeps)).orders.map((order) => order.state),
		['PENDING_APPROVAL', 'PENDING_APPROVAL']
	);
	await assert.rejects(acceptWebOrder(routed, samarinda, session, group.id, groupDeps), {
		status: 409
	});
	await assert.rejects(rejectWebOrder(routed, samarinda, group.id, groupDeps), { status: 409 });
	assert.deepEqual(groups.calls, []);
	await assert.rejects(
		reviewGroupOrder(routed, samarinda, group.id, 'APPROVED', {
			fetchImpl: () => Promise.resolve(new Response(null, { status: 503 }))
		}),
		{ status: 502 }
	);
	assert.equal(groups.orders.get(group.id)?.state, 'PENDING_APPROVAL');
	await reviewGroupOrder(routed, samarinda, group.id, 'APPROVED', groupDeps);
	await assert.rejects(reviewGroupOrder(routed, samarinda, group.id, 'REJECTED', groupDeps), {
		status: 409
	});
	await reviewGroupOrder(routed, samarinda, 'ZT-GRP333', 'REJECTED', groupDeps);
	assert.equal(groups.orders.get(group.id)?.state, 'AWAITING_PAYMENT');
	assert.equal(groups.orders.get('ZT-GRP333')?.state, 'CANCELLED');
	assert.equal((await listWebOrdersForBranch(routed, samarinda, groupDeps)).orders.length, 0);
	assert.equal(commits, 0);
	assert.equal(kioskRejected.size, 0);
	groups.orders.get(group.id)!.state = 'PAID';
	assert.deepEqual(
		(await listWebOrdersForBranch(routed, samarinda, groupDeps)).orders[0]?.group,
		group.group
	);

	const beforeKiosk = await listWebOrdersForBranch(routed, samarinda, {
		fetchImpl: webKiosk.fetchImpl
	});
	assert.deepEqual(
		beforeKiosk.orders.map(({ id }) => id),
		['ZT-KSK222', 'ZT-REJ333']
	);
	assert.equal(beforeKiosk.orders[0]?.channel, 'KIOSK');
	await assert.rejects(
		acceptWebOrder(routed, samarinda, session, 'ZT-KSK222', { fetchImpl: webKiosk.fetchImpl }),
		{ status: 409 }
	);
	assert.equal(commits, 0);
	const disconnected = await acceptWebOrder(routed, samarinda, session, 'ZT-KSK222', {
		verifiedKioskPayTotal: 15000,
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

	await runRealKioskAndContractChecks({
		db,
		env,
		platform,
		samarinda,
		session,
		concOther,
		token: TOKEN,
		fakeWeb,
		webOrder,
		acceptOptions
	});

	console.log('web-orders-tests: kontrak pesanan web lulus');
} finally {
	await close();
}
process.exit(0);
