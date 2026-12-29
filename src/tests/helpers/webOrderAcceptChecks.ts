import assert from 'node:assert/strict';
import { CheckoutDomainError } from '../../lib/server/checkout/utils';
import { listOrderQueue, transitionOrderPreparation } from '../../lib/server/orderQueue/useCase';
import { readWebOrdersConfig, parseWebOrder } from '../../lib/server/webOrders/client';
import { outletForBranch, webKey, webOrderIdFromKey } from '../../lib/server/webOrders/mapping';
import {
	acceptWebOrder,
	listWebOrdersForBranch,
	rejectWebOrder
} from '../../lib/server/webOrders/useCase';
import { WebOrderError } from '../../lib/server/webOrders/types';
import { POST as acceptWebOrderRoute } from '../../routes/api/antrean/web/[id]/terima/+server';
import { checkWebItemParser, checkWebContacts } from './webOrderOptions';
import {
	TOKEN,
	db,
	samarinda,
	session,
	kasirSession,
	env,
	platform,
	fakeWeb,
	webOrder,
	groupOrder,
	outletOrder
} from './webOrderFixture';

export async function checkWebOrderAcceptance() {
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

	return { outlet, group, web };
}
