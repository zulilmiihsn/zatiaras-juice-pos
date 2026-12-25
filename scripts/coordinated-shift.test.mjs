// Local workerd and disposable D1 only. No deployment credentials or network service.
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'vite';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Pertahankan satu entri yang sudah masuk D1 agar drain berikutnya mengulang komit yang sama.
async function interruptSaleProjection(db, branch, post) {
	const head = await post(branch, 'projection-peek', null);
	assert.equal(head.kind, 'sale-recorded');
	const { request, receipt, orderNumber, orderDate } = head.record;
	const readSale = () =>
		db
			.prepare(
				`SELECT b.id, b.transaction_id, b.nominal, b.nomor_harian, b.tanggal_nomor, b.receipt_snapshot,
					(SELECT COUNT(*) FROM transaksi_kasir t
					 WHERE t.cabang_id=b.cabang_id AND t.buku_kas_id=b.id) AS details,
					(SELECT COUNT(*) FROM produk_mutasi m
					 WHERE m.cabang_id=b.cabang_id AND m.referensi_id=b.transaction_id) AS movements
				 FROM buku_kas b WHERE b.cabang_id=? AND b.idempotency_key=?`
			)
			.bind(branch, `kiosk:${request.id}`)
			.first();
	assert.equal(await readSale(), null);
	assert.deepEqual(await post(branch, 'fixture-sale-before-ack', null), {
		sequence: head.sequence
	});
	const committed = await readSale();
	assert.equal(committed.nominal, 10000);
	assert.equal(committed.nomor_harian, orderNumber);
	assert.equal(committed.tanggal_nomor, orderDate);
	assert.equal(committed.details, 1);
	assert.equal(committed.movements, 1);
	// Pengaturan cetak diisi saat proyeksi. Isi penjualan harus tetap persis sama.
	assert.deepEqual({ ...JSON.parse(committed.receipt_snapshot), settings: null }, receipt);
	assert.equal((await post(branch, 'projection-peek', null)).sequence, head.sequence);
	return async () => {
		assert.deepEqual(await readSale(), committed, 'Retry mengubah transaksi yang sudah masuk D1');
	};
}

// Hold one D1 insert to prove that the coordinator, not the lagging projection, fences close.
async function verifyCatatLedger(db, branch, post, dispatchPost, fields, profile, password) {
	const { token } = await post(branch, 'device/enroll', profile);
	const { sid } = await post(branch, 'device/login', {
		token,
		username: profile.username,
		password
	});
	assert.ok(sid && sid !== fields.sid && token !== fields.token);
	const otherPhone = { branch, token, sid };
	const id = 'catat-shift';
	const owner = { branch, actorId: 'owner', id };
	const firstPhone = await post(branch, 'device/session', fields);
	assert.equal(firstPhone.userId, profile.userId);
	const actor = { role: 'kasir', userId: firstPhone.userId, username: profile.username };
	const expense = {
		id: 'catat-out',
		sumber: 'catat',
		id_sesi_toko: id,
		waktu: '2026-12-01T08:00:00.000Z',
		tipe: 'out',
		jenis: 'beban_usaha',
		metode_bayar: 'tunai',
		nominal: 7500,
		deskripsi: 'Belanja es'
	};
	const record = (overrides = {}, user = actor) =>
		dispatchPost(`/${branch}/ledger/catat?recovery`, {
			branch,
			input: { entry: { ...expense, ...overrides }, actor: user }
		});
	const active = () =>
		db
			.prepare('SELECT is_active FROM sesi_toko WHERE cabang_id=? AND id=?')
			.bind(branch, id)
			.first('is_active');
	assert.equal(
		(await post(branch, 'owner/shift-open', { ...owner, openingCash: 100000 })).status,
		'opened'
	);
	await post(branch, 'project', null);
	assert.equal(await active(), 1);
	// Without an ID-conflict check there is no commitment; the phone keeps its original ID.
	await post(branch, 'quota', 'read');
	try {
		assert.equal((await record()).status, 503);
		assert.equal(await post(branch, 'projection-peek', null), null);
		const check = await post(branch, 'device/session', otherPhone);
		assert.equal(check.shiftStatus.salesSummary.expectedCash, 100000);
	} finally {
		await post(branch, 'quota', null);
	}
	await db
		.prepare(
			"CREATE TRIGGER fixture_catat_hold BEFORE INSERT ON buku_kas WHEN NEW.id='catat-out' BEGIN SELECT RAISE(ABORT, 'fixture: pending Catat'); END"
		)
		.run();
	try {
		const duplicates = await Promise.all([record(), record()]);
		const results = await Promise.all(duplicates.map((response) => response.json()));
		assert.equal(results.filter((result) => result.duplicate === false).length, 1);
		assert.ok(results.every((result) => result.ok && result.pending_sync));
		assert.equal((await record({ nominal: 7501 })).status, 409);
		assert.equal((await record({}, { ...actor, userId: 'other' })).status, 409);
		assert.equal(
			(await record({ id: 'catat-in', tipe: 'in', jenis: 'lainnya', nominal: 3000 })).status,
			200
		);
		assert.equal((await record({ id: 'catat-qris', metode_bayar: 'qris' })).status, 200);
		const { shiftStatus } = await post(branch, 'device/session', otherPhone);
		assert.deepEqual((await post(branch, 'device/session', fields)).shiftStatus, shiftStatus);
		assert.deepEqual(shiftStatus.salesSummary, {
			cashSales: 0,
			nonCashSales: 0,
			saleCount: 0,
			manualCashOut: 7500,
			manualCashIn: 3000,
			expectedCash: 95500
		});
		assert.equal(
			(await post(branch, 'device/shift-close', { ...otherPhone, id, pin: '9876' })).status,
			'closed'
		);
		assert.equal(await active(), 1, 'D1 has not yet received the closing event');
		assert.equal((await record({ id: 'catat-after-close' })).status, 409);
		assert.equal((await (await record()).json()).duplicate, true);
		assert.equal((await post(branch, 'projection-peek', null)).kind, 'catat-recorded');
	} finally {
		await db.prepare('DROP TRIGGER fixture_catat_hold').run();
	}
	const beforeAck = await post(branch, 'fixture-catat-before-ack', null);
	assert.equal((await post(branch, 'projection-peek', null)).sequence, beforeAck.sequence);
	await post(branch, 'project', null);
	const closing = await post(branch, 'projection-peek', null);
	assert.equal(closing.kind, 'shift-closed');
	assert.equal(closing.record.salesSummary.expectedCash, 95500);
	await post(branch, 'project', null);
	assert.equal(await active(), 0);
	assert.equal(await post(branch, 'projection-peek', null), null);
	assert.deepEqual(await (await record()).json(), {
		ok: true,
		duplicate: true,
		pending_sync: false
	});
	const totals = await db
		.prepare(
			`SELECT COUNT(*) AS n, SUM(CASE WHEN metode_bayar='tunai'
			THEN CASE WHEN tipe='in' THEN nominal ELSE -nominal END ELSE 0 END) AS delta
		 FROM buku_kas WHERE cabang_id=? AND id_sesi_toko=? AND sumber='catat'`
		)
		.bind(branch, id)
		.first();
	assert.deepEqual({ ...totals }, { n: 3, delta: -4500 });
	console.log(
		`coordinated-shift: ${branch} Catat replay, delayed projection and cash close verified`
	);
}

const branchOrigin = process.argv.includes('--branch-origin');
const dir = await mkdtemp(join(tmpdir(), 'shift-workerd-'));
let runtime;
try {
	await build({
		configFile: false,
		logLevel: 'warn',
		resolve: { alias: { $lib: resolve('src/lib') } },
		build: {
			lib: {
				entry: resolve('scripts/fixtures/shift-worker.ts'),
				formats: ['es'],
				fileName: () => 'worker.mjs'
			},
			rolldownOptions: { external: ['node:crypto'] },
			outDir: dir,
			copyPublicDir: false
		}
	});
	runtime = new Miniflare(
		convertV4MiniflareOptions({
			modules: true,
			scriptPath: join(dir, 'worker.mjs'),
			modulesRoot: dir,
			compatibilityDate: '2026-06-29',
			compatibilityFlags: ['nodejs_compat'],
			d1Databases: {
				DB_SAMARINDA_GROUP: 'kiosk-test-samarinda',
				DB_BALIKPAPAN_GROUP: 'kiosk-test-balikpapan',
				DB_BERAU_GROUP: 'kiosk-test-berau'
			},
			resourcePersistencePath: join(dir, 'state'),
			durableObjects: { SHIFT: { className: 'ShiftFixture', useSQLite: true } }
		})
	);
	const address = await runtime.ready;
	// Fresh loopback sockets avoid reusing idle undici keep-alive connections closed by workerd during browser pauses.
	const dispatchPost = (targetPath, payload) =>
		new Promise((resolveResponse, reject) => {
			const body = Buffer.from(JSON.stringify(payload));
			const outgoing = httpRequest(
				new URL(targetPath, address),
				{
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						'content-length': String(body.byteLength)
					},
					agent: false
				},
				(incoming) => {
					const chunks = [];
					incoming.on('data', (chunk) => chunks.push(chunk));
					incoming.on('error', reject);
					incoming.on('end', () => {
						const responseHeaders = new Headers();
						for (const [key, value] of Object.entries(incoming.headers)) {
							if (Array.isArray(value)) {
								for (const item of value) responseHeaders.append(key, item);
							} else if (typeof value === 'string') {
								responseHeaders.set(key, value);
							}
						}
						resolveResponse(
							new Response(Buffer.concat(chunks), {
								status: incoming.statusCode ?? 500,
								headers: responseHeaders
							})
						);
						outgoing.destroy();
					});
				}
			);
			outgoing.on('error', reject);
			outgoing.end(body);
		});
	const send = async (branch, action, input, scope = '') => {
		const res = await dispatchPost(`/${branch}/${action}${scope}`, input);
		const body = await res.json();
		assert.equal(res.status, body?.ok === false ? 401 : action === 'device/enroll' ? 201 : 200);
		return body;
	};
	const post = send;
	const initDb = async (branch) => {
		const db = await runtime.getD1Database(`DB_${branch.toUpperCase()}_GROUP`);
		for (const name of (await readdir('drizzle')).filter((name) => name.endsWith('.sql')).sort()) {
			const statements = (await readFile(join('drizzle', name), 'utf8'))
				.split('--> statement-breakpoint')
				.map((sql) => sql.trim())
				.filter(Boolean);
			await db.batch(statements.map((sql) => db.prepare(sql)));
		}
		return db;
	};
	const { hash } = await import('bcryptjs');
	const password = crypto.randomUUID();
	const profile = {
		userId: 'user-1',
		username: 'kasir',
		role: 'kasir',
		credentialVersion: '2026-01-01T00:00:00.000Z',
		verifier: await hash(password, 4)
	};
	const enroll = () => post('berau', 'device/enroll', profile);
	const [device1, device2] = await Promise.all([enroll(), enroll()]);
	assert.ok(device1.token && device2.token && device1.token !== device2.token);
	const login = (token, pass = password, branch = 'berau') =>
		post(branch, 'device/login', { token, username: profile.username, password: pass });
	assert.equal((await login(device1.token, 'invalid')).ok, false);
	assert.equal((await login(device1.token, password, 'samarinda')).ok, false);
	const [s1, s2] = await Promise.all([login(device1.token), login(device2.token)]);
	assert.ok(s1.ok && s2.ok && s1.sid !== s2.sid);
	const open = (device, session, id, cash = 100000) =>
		post('berau', 'device/shift-open', {
			token: device.token,
			sid: session.sid,
			id,
			openingCash: cash,
			userId: 'spoofed'
		});
	const check = (token, sid) => post('berau', 'device/session', { token, sid });
	const webDevice = await enroll();
	const web = {
		token: webDevice.token,
		sid: 'web:berau.' + crypto.randomUUID(),
		userId: profile.userId,
		expiresAt: Date.now() + 3600000
	};
	const bind = (fields) => post('berau', 'device/bind-web', fields);
	assert.equal((await bind({ ...web, userId: 'other' })).ok, false);
	assert.equal((await bind(web)).ok, true);
	const later = { ...web, expiresAt: Date.now() + 6 * 3600000 };
	assert.equal((await bind(later)).ok, true);
	assert.equal((await check(web.token, web.sid)).expiresAt, later.expiresAt);
	assert.equal((await bind({ ...web, sid: 'web:berau.' + crypto.randomUUID() })).ok, false);
	await post('berau', 'device/logout', web);
	assert.equal((await bind(later)).ok, false);
	assert.equal((await check(web.token, web.sid)).ok, false);
	assert.equal((await post('berau', 'device/web-status', { sid: web.sid })).revoked, true);
	const delayed = {
		...web,
		token: (await enroll()).token,
		sid: 'web:berau.' + crypto.randomUUID()
	};
	await post('berau', 'device/logout', delayed);
	assert.equal((await bind(delayed)).ok, false);
	assert.deepEqual(await check(device2.token, s1.sid), { ok: false });
	assert.equal((await check(device2.token, s2.sid)).shiftStatus.state, 'uninitialized');
	assert.equal((await open(device2, s1, 'a')).ok, false);
	assert.equal((await open(device1, s1, 'a')).status, 'uninitialized');
	await post('berau', 'seed-closed', null);
	assert.equal((await open(device1, s1, 'a')).status, 'policy-blocked');
	assert.equal((await check(device2.token, s2.sid)).shiftStatus.state, 'policy-blocked');
	await post('berau', 'seed-unlocked', null);
	assert.equal((await check(device2.token, s2.sid)).shiftStatus.state, 'closed');
	const opened = await Promise.all([open(device1, s1, 'a'), open(device2, s2, 'b')]);
	assert.deepEqual(opened.map((r) => r.status).sort(), ['already-open', 'opened']);
	assert.equal(opened[0].shift.userId, profile.userId);
	assert.deepEqual(opened[0].shift, opened[1].shift);
	assert.equal((await open(device1, s1, 'a')).status, 'replayed');
	assert.equal((await open(device2, s2, 'c', 123)).status, 'conflict');
	assert.deepEqual((await check(device2.token, s2.sid)).shiftStatus, {
		state: 'open',
		id: opened[0].shift.id,
		openingCash: 100000,
		salesSummary: { cashSales: 0, nonCashSales: 0, saleCount: 0, expectedCash: 100000 }
	});
	assert.equal((await check(device2.token, s1.sid)).ok, false);
	await post('berau', 'device/logout', { token: device1.token, sid: s1.sid });
	assert.equal((await check(device1.token, s1.sid)).ok, false);
	assert.equal((await check(device2.token, s2.sid)).ok, true);
	const close = (device, session, id) =>
		post('berau', 'device/shift-close', { token: device.token, sid: session.sid, id });
	assert.equal((await close(device1, s1, opened[0].shift.id)).ok, false);
	assert.equal((await close(device2, s2, 'wrong-shift')).status, 'conflict');
	const { token: priceToken, catalog } = await post('berau', 'sale-token', null);
	const publishCatalog = (snapshot) =>
		post('berau', 'device/catalog', { branch: 'berau', catalog: snapshot });
	assert.equal((await publishCatalog({ ...catalog, branch: 'samarinda' })).ok, false);
	assert.equal((await publishCatalog(catalog)).status, 'updated');
	assert.equal(
		(
			await publishCatalog({
				...catalog,
				fetched_at: new Date(Date.parse(catalog.fetched_at) - 1000).toISOString()
			})
		).status,
		'unchanged'
	);
	const sale = {
		id: 'sale-0001',
		shiftId: opened[0].shift.id,
		payment: 'tunai',
		cash: 30000,
		items: [{ product_id: 'juice', jumlah: 2, product_price_token: priceToken }]
	};
	const sendSale = (input) => post('berau', 'sale', input);
	assert.equal((await sendSale({ ...sale, cash: 1 })).saleError, 400);
	assert.equal((await post('samarinda', 'sale', sale)).saleError, 400);
	assert.equal((await sendSale(sale)).saleError, 409);
	await post('berau', 'seed-numbering', 42);
	const sales = await Promise.all([sendSale(sale), sendSale(sale)]);
	assert.equal((await post('berau', 'seed-numbering', 2)).lastNumber, 42);
	assert.deepEqual(sales.map((r) => r.status).sort(), ['recorded', 'replayed']);
	assert.deepEqual(sales[0].receipt, sales[1].receipt);
	assert.equal(sales[0].receipt.total_amount, 20000);
	assert.equal(sales[0].receipt.change, 10000);
	assert.equal((await sendSale({ ...sale, cash: 31000 })).saleError, 409);
	const checkout = {
		branch: 'berau',
		token: device2.token,
		sid: s2.sid,
		id: 'sale-qris',
		shiftId: sale.shiftId,
		productId: 'juice',
		qty: 2,
		unitPrice: 10000,
		payment: 'qris'
	};
	const deviceSession = await post('berau', 'device/session', {
		branch: 'berau',
		token: device2.token,
		sid: s2.sid
	});
	assert.deepEqual(deviceSession.products, [
		{
			id: 'juice',
			nama: 'Jus',
			harga: 10000,
			hargaJumbo: 15000,
			addOns: [{ id: 'jelly', nama: 'Jeli', harga: 2000 }]
		}
	]);
	assert.equal(deviceSession.offlineCashGrant?.branch, 'berau');
	assert.equal(deviceSession.offlineCashGrant?.userId, deviceSession.userId);
	assert.equal(deviceSession.offlineCashGrant?.shiftId, sale.shiftId);
	assert.equal(deviceSession.offlineCashGrant?.catalogExpiresAt, deviceSession.catalogExpiresAt);
	const { issuedAt, expiresAt } = deviceSession.offlineCashGrant;
	assert.equal(expiresAt - issuedAt, 24 * 60 * 60 * 1000);
	assert.ok(expiresAt <= deviceSession.catalogExpiresAt);
	assert.equal((await post('berau', 'device/sale', { ...checkout, sid: s1.sid })).ok, false);
	assert.equal(
		(await post('berau', 'device/sale', { ...checkout, unitPrice: 1 })).status,
		'rejected'
	);
	const cartCheckout = {
		...checkout,
		lines: [
			{ productId: 'juice', qty: 1, unitPrice: 10000 },
			{ productId: 'juice', qty: 1, unitPrice: 17000, portion: 'jumbo', addOnIds: ['jelly'] },
			{ customName: 'Es kelapa', qty: 2, unitPrice: 5000 }
		]
	};
	assert.equal(
		(
			await post('berau', 'device/sale', {
				...cartCheckout,
				lines: [{ ...cartCheckout.lines[1], addOnIds: ['unavailable'] }]
			})
		).status,
		'rejected'
	);
	const qris = await post('berau', 'device/sale', cartCheckout);
	const repeatedQris = await post('berau', 'device/sale', cartCheckout);
	assert.equal(qris.receipt.items.length, 3);
	assert.equal(qris.receipt.total_amount, 37000);
	assert.equal(qris.receipt.items[1].harga_dasar, 15000);
	assert.equal(qris.receipt.items[1].tambahan[0].id, 'jelly');
	assert.equal(repeatedQris.status, 'replayed');
	assert.equal(sales[0].orderNumber, 43);
	assert.equal(qris.orderNumber, 44);
	assert.equal(repeatedQris.orderNumber, 44);
	assert.deepEqual(repeatedQris.receipt, qris.receipt);
	assert.equal(qris.status, 'recorded');
	const mixedFeed = await post('berau', 'production', { branch: 'berau', action: 'list' });
	const mixedOrders = mixedFeed.orders.filter((order) => order.key === 'kiosk:' + cartCheckout.id);
	assert.equal(mixedOrders.length, 1);
	assert.deepEqual(
		mixedOrders[0].items.map(({ nama, tambahan }) => ({ nama, tambahan })),
		[
			{ nama: 'Jus (Reguler)', tambahan: [] },
			{ nama: 'Jus (Jumbo)', tambahan: [{ nama: 'Jeli' }] },
			{ nama: 'Es kelapa', tambahan: [] }
		]
	);
	const catalogExpiry = await post('berau', 'fixture-catalog', '2000-01-01T00:00:00.000Z');
	try {
		const recovered = await post('berau', 'device/sale', cartCheckout);
		assert.equal(recovered.status, 'replayed', 'Retry tidak bergantung pada katalog terbaru');
		assert.equal(recovered.orderNumber, qris.orderNumber);
		assert.deepEqual(recovered.receipt, qris.receipt);
		const mismatched = await post('berau', 'device/sale', {
			...cartCheckout,
			lines: [...cartCheckout.lines.slice(0, 2), { ...cartCheckout.lines[2], unitPrice: 1 }]
		});
		assert.equal(mismatched.status, 'rejected');
		assert.equal(mismatched.receipt, undefined);
		const newSale = await post('berau', 'device/sale', {
			...cartCheckout,
			id: 'sale-expired-catalog'
		});
		assert.equal(newSale.status, 'rejected');
	} finally {
		assert.equal(catalogExpiry, '2000-01-01T00:00:00.000Z');
		await post('berau', 'fixture-catalog', catalog.expires_at);
	}
	const extraSoldOut = await post('berau', 'device/sale', {
		...cartCheckout,
		id: 'sale-extra-sold-out',
		lines: [cartCheckout.lines[1]]
	});
	assert.equal(extraSoldOut.status, 'rejected');
	assert.match(extraSoldOut.message, /Stok bahan/);
	const salesSummary = {
		cashSales: 20000,
		nonCashSales: 37000,
		saleCount: 2,
		expectedCash: 120000
	};
	assert.deepEqual((await check(device2.token, s2.sid)).shiftStatus.salesSummary, salesSummary);
	const closures = await Promise.all([
		close(device2, s2, opened[0].shift.id),
		close(device2, s2, opened[0].shift.id)
	]);
	assert.deepEqual(closures.map((r) => r.status).sort(), ['closed', 'replayed']);
	assert.deepEqual(closures[0].shift, closures[1].shift);
	assert.deepEqual(closures[0].shift.salesSummary, salesSummary);
	const peek = () => post('berau', 'projection-peek', null);
	const ack = (seq) => post('berau', 'projection-ack', seq);
	const firstEvent = await peek();
	assert.equal(firstEvent.sequence, 1);
	assert.equal(firstEvent.record.shift.id, opened[0].shift.id);
	assert.equal(await ack(2), false, 'cannot skip unsynchronized shift open');
	assert.deepEqual(await peek(), firstEvent, 'without confirmed commit the head stays put');
	for (const [index, kind] of [
		'shift-opened',
		'sale-recorded',
		'sale-recorded',
		'shift-closed'
	].entries()) {
		const event = await peek();
		assert.equal(event.sequence, index + 1);
		assert.equal(event.kind, kind);
		assert.equal(await ack(event.sequence), true);
		assert.equal(await ack(event.sequence), true);
	}
	assert.equal(await peek(), null);
	assert.equal((await check(device2.token, s2.sid)).shiftStatus.state, 'closed');
	assert.equal((await open(device2, s2, 'b')).status, 'replayed');
	assert.equal((await check(device2.token, s2.sid)).shiftStatus.state, 'closed');
	assert.equal((await sendSale(sale)).status, 'replayed');
	assert.equal((await sendSale({ ...sale, id: 'sale-0003' })).saleError, 409);
	const next = await open(device2, s2, 'next');
	assert.equal(next.status, 'opened');
	assert.equal((await close(device2, s2, opened[0].shift.id)).status, 'replayed');
	assert.equal((await check(device2.token, s2.sid)).shiftStatus.id, 'next');
	const freshS1 = await login(device1.token);
	assert.ok(freshS1.ok);
	const competingSale = (device, session, id) =>
		post('berau', 'device/sale', {
			...checkout,
			id,
			shiftId: 'next',
			token: device.token,
			sid: session.sid
		});
	const competing = await Promise.all([
		competingSale(device1, freshS1, 'sale-stock-1'),
		competingSale(device2, s2, 'sale-stock-2')
	]);
	assert.deepEqual(competing.map((result) => result.status).sort(), ['recorded', 'rejected']);
	assert.match(competing.find((result) => result.status === 'rejected').message, /Stok produk/);
	const [lastSale, lastClose] = await Promise.all([
		sendSale({
			...sale,
			id: 'sale-last',
			shiftId: 'next',
			items: [{ ...sale.items[0], jumlah: 1 }]
		}),
		close(device2, s2, 'next')
	]);
	assert.equal(lastClose.status, 'closed');
	assert.ok(lastSale.status === 'recorded' || lastSale.saleError === 409);
	assert.equal(lastClose.shift.salesSummary.saleCount, lastSale.status === 'recorded' ? 2 : 1);
	assert.equal(
		lastClose.shift.salesSummary.expectedCash,
		lastSale.status === 'recorded' ? 110000 : 100000
	);
	for (let i = 0; i < 5; i++) await login(device1.token, 'invalid');
	assert.equal((await login(device1.token)).ok, false);
	await post('berau', 'device/revoke', { token: device2.token });
	assert.equal((await check(device2.token, s2.sid)).ok, false);
	const ownerDevice = await post('berau', 'device/enroll', {
		...profile,
		username: 'pemilik',
		userId: 'owner-1',
		role: 'pemilik'
	});
	assert.ok(ownerDevice.token);
	const ownerLogin = { username: 'pemilik', password, token: ownerDevice.token };
	assert.equal(
		(await post('berau', 'device/login', { ...ownerLogin, token: device1.token })).ok,
		false
	);
	const ownerSession = await post('berau', 'device/login', ownerLogin);
	assert.equal(ownerSession.ok, true);
	const identity = await check(ownerDevice.token, ownerSession.sid);
	assert.equal(identity.userId, 'owner-1');
	assert.equal(identity.scope, 'operasional');
	const ownerProfile = { ...profile, username: 'pemilik', userId: 'owner-1', role: 'pemilik' };
	const otherOwnerDevice = await post('berau', 'device/enroll', ownerProfile);
	assert.equal(identity.role, undefined, 'never issue general owner authority');
	const revoke = () =>
		post('berau', 'device/revoke-credential', {
			userId: ownerProfile.userId,
			credentialVersion: ownerProfile.credentialVersion
		});
	assert.equal((await revoke()).ok, true);
	assert.equal((await check(ownerDevice.token, ownerSession.sid)).ok, false);
	assert.equal(
		(await post('berau', 'device/login', { ...ownerLogin, token: otherOwnerDevice.token })).ok,
		false
	);
	assert.equal((await post('berau', 'device/enroll', ownerProfile)).ok, false);
	const newOwner = await post('berau', 'device/enroll', {
		...ownerProfile,
		credentialVersion: '2026-01-02T00:00:00.000Z'
	});
	assert.ok(newOwner.token);
	assert.equal((await revoke()).ok, true);
	assert.equal(
		(await post('berau', 'device/login', { ...ownerLogin, token: newOwner.token })).ok,
		true
	);
	assert.equal((await post('samarinda', 'device/enroll', ownerProfile)).ok, true);
	const input = { id: 'hp1', userId: 'kasir', openingCash: 100000, openedAt: 1000 };
	assert.equal((await post('balikpapan', 'open', input)).status, 'uninitialized');
	await post('berau', 'seed-closed', null);
	const [a, b] = await Promise.all([
		post('berau', 'open', input),
		post('berau', 'open', { ...input, id: 'hp2' })
	]);
	assert.deepEqual([a.status, b.status].sort(), ['already-open', 'opened']);
	assert.deepEqual(a.shift, b.shift);
	assert.equal(
		(await post('berau', 'open', { ...input, id: 'hp3', openingCash: 20000 })).status,
		'conflict'
	);
	assert.equal((await post('berau', 'open', input)).status, 'replayed');
	assert.equal((await post('samarinda', 'open', input)).status, 'uninitialized');
	const backends = new Map();
	for (const branch of ['balikpapan', 'samarinda', 'berau']) {
		const db = await initDb(branch);
		backends.set(branch, {
			db,
			bridge: (path, body) =>
				runtime.dispatchFetch(new URL(`/${branch}${path}?recovery`, address), {
					method: 'POST',
					body: JSON.stringify(body)
				})
		});
		const post = (branch, action, input) => send(branch, action, input, '?recovery');
		for (const [index, quota] of ['read', 'write'].entries()) {
			if (index === 0) {
				await db
					.prepare(
						`INSERT INTO produk(id,cabang_id,nama,harga,stok,lacak_stok,lacak_bahan,is_active) VALUES ('juice','${branch}','Jus',10000,20,1,0,1)`
					)
					.run();
				assert.equal((await post(branch, 'activate', null)).failed, true);
				// Provision a disposable Worker key without publishing a Pages catalog.
				await post(branch, 'sale-token', null);
				await db
					.prepare(
						`INSERT INTO pengaturan(id,cabang_id,kunci,pin) VALUES ('kiosk-pin-fixture','${branch}',NULL,'9876')`
					)
					.run();
				assert.match((await post(branch, 'activate', null)).error, /PIN lama/);
				assert.equal(
					await db
						.prepare(`SELECT cabang_id FROM kiosk_shift_cutover WHERE cabang_id='${branch}'`)
						.first(),
					null
				);
				await db
					.prepare(
						`UPDATE pengaturan SET pin=NULL,pin_hash=? WHERE cabang_id='${branch}' AND id='kiosk-pin-fixture'`
					)
					.bind(await post(branch, 'fixture-pin-hash', '9876'))
					.run();
				await db
					.prepare(
						`INSERT INTO sesi_toko(id,cabang_id,waktu_buka,kas_awal,is_active) VALUES ('pilot-legacy-open','${branch}','2026-01-01T00:00:00Z',0,1)`
					)
					.run();
				assert.match((await post(branch, 'activate', null)).error, /KIOS_SHIFT_STILL_OPEN/);
				assert.equal(
					await db
						.prepare(`SELECT cabang_id FROM kiosk_shift_cutover WHERE cabang_id='${branch}'`)
						.first(),
					null
				);
				await db
					.prepare(`DELETE FROM sesi_toko WHERE id='pilot-legacy-open' AND cabang_id='${branch}'`)
					.run();
				assert.deepEqual(await post(branch, 'activate', null), { ok: true, status: 'initialized' });
				assert.deepEqual(await post(branch, 'activate', null), {
					ok: true,
					status: 'already-initialized'
				});
			}
			if (index === 0) {
				const id = crypto.randomUUID();
				await db
					.prepare(
						`INSERT INTO archive_jobs(id,cabang_id,before_year,cutoff,status,owner_token,lease_expires_at,created_at,updated_at)
					VALUES(?,?,2025,'2025-01-01','uploading',?,?,'2025-01-01','2025-01-01')`
					)
					.bind(id, branch, crypto.randomUUID(), Date.now() + 600000)
					.run();
				const archive = (action) =>
					backends.get(branch).bridge('/owner/archive-job', { branch, input: { id, action } });
				const open = () =>
					post(branch, 'owner/shift-open', {
						branch,
						actorId: 'owner',
						id: 'archive-race',
						pin: '9876',
						openingCash: 0
					});
				assert.equal((await archive('reserve')).status, 200);
				assert.equal((await open()).status, 'archiving');
				// Neither an early release nor a lost owner's response can un-fence an active D1 batch.
				assert.equal((await archive('release')).status, 200);
				assert.equal((await open()).status, 'archiving');
				await db
					.prepare('UPDATE archive_jobs SET lease_expires_at=0 WHERE cabang_id=? AND id=?')
					.bind(branch, id)
					.run();
				assert.equal((await open()).status, 'opened');
				assert.equal(
					await db
						.prepare('SELECT status FROM archive_jobs WHERE cabang_id=? AND id=?')
						.bind(branch, id)
						.first('status'),
					'orphan'
				);
				// Shift opening has not reached D1: the coordinator must still deny a reservation.
				assert.equal((await archive('reserve')).status, 409);
				assert.equal(
					(
						await post(branch, 'owner/shift-close', {
							branch,
							actorId: 'owner',
							id: 'archive-race',
							pin: '9876'
						})
					).status,
					'closed'
				);
				assert.equal((await archive('reserve')).status, 409);
				await post(branch, 'project', null);
				// Simulate a lost release after commit, followed by a restore before the next open.
				await db
					.prepare("UPDATE archive_jobs SET status='uploading' WHERE cabang_id=? AND id=?")
					.bind(branch, id)
					.run();
				assert.equal((await archive('reserve')).status, 200);
				for (const status of ['completed', 'restored']) {
					await db
						.prepare('UPDATE archive_jobs SET status=? WHERE cabang_id=? AND id=?')
						.bind(status, branch, id)
						.run();
				}
				const nextId = 'after-restored-archive';
				assert.equal(
					(
						await post(branch, 'owner/shift-open', {
							branch,
							actorId: 'owner',
							id: nextId,
							pin: '9876',
							openingCash: 0
						})
					).status,
					'opened'
				);
				assert.equal(
					(
						await post(branch, 'owner/shift-close', {
							branch,
							actorId: 'owner',
							id: nextId,
							pin: '9876'
						})
					).status,
					'closed'
				);
				await post(branch, 'project', null);
			}
			const racikBrowser = process.argv.includes('--racik-browser') && branch === 'berau';
			const testBrowser = process.argv.includes('--browser') || (racikBrowser && quota === 'read');
			await post(branch, 'quota', quota);
			if (index === 0 && (branchOrigin || process.argv.includes('--browser') || racikBrowser))
				await db
					.prepare(
						`INSERT INTO profil(id,cabang_id,username,password,role) VALUES (?, '${branch}', ?, ?, 'kasir')`
					)
					.bind(profile.userId, profile.username, profile.verifier)
					.run();
			if (testBrowser) {
				const { exerciseKioskBrowser } = await import('./fixtures/kiosk-browser.mjs');
				await exerciseKioskBrowser({
					db,
					branch,
					quota,
					password,
					username: profile.username,
					bridge: (path, body) => dispatchPost(`/${branch}${path}?recovery`, body)
				});
			} else {
				const devices = await Promise.all([
					post(branch, 'device/enroll', profile),
					post(branch, 'device/enroll', profile)
				]);
				const sessions = await Promise.all(
					devices.map((device) =>
						post(branch, 'device/login', {
							token: device.token,
							username: profile.username,
							password
						})
					)
				);
				assert.ok(sessions.every((session) => session.ok));
				const fields = (i) => ({ branch, token: devices[i].token, sid: sessions[i].sid });
				assert.equal((await post(branch, 'device/session', fields(0))).pinRequired, true);
				assert.equal(
					(
						await post(branch, 'device/shift-open', {
							...fields(0),
							id: `shift-${quota}`,
							openingCash: 100000,
							pin: '0000'
						})
					).status,
					'policy-blocked'
				);
				const shift = (
					await post(branch, 'device/shift-open', {
						...fields(0),
						id: `shift-${quota}`,
						openingCash: 100000,
						pin: '9876'
					})
				).shift;
				const sales = await Promise.all(
					[0, 1].map((i) =>
						post(branch, 'device/sale', {
							...fields(i),
							id: `sale-${quota}-${i}`,
							shiftId: shift.id,
							productId: 'juice',
							qty: 1,
							unitPrice: 10000,
							payment: 'tunai',
							cash: 12000
						})
					)
				);
				assert.ok(
					sales.every((sale) => sale.status === 'recorded' && sale.receipt.change === 2000)
				);
				assert.equal(new Set(sales.map((sale) => sale.orderNumber)).size, 2);
				assert.equal(
					(await post(branch, 'device/shift-close', { ...fields(0), id: shift.id, pin: '9876' }))
						.status,
					'closed'
				);
			}
			const head = await post(branch, 'projection-peek', null);
			assert.match((await post(branch, 'rollback', null)).error, /Sinkronisasi kios belum selesai/);
			assert.deepEqual(await post(branch, 'projection-peek', null), head);
			const shiftId = head.record.shift.id;
			assert.equal((await post(branch, 'project', null)).failed, true);
			assert.deepEqual(await post(branch, 'projection-peek', null), head);
			await post(branch, 'quota', null);
			for (let tick = 0; tick < 3; tick++)
				assert.deepEqual(await post(branch, 'project', null), { ok: true });
			assert.equal(await post(branch, 'projection-peek', null), null);
			const totals = await db
				.prepare(
					`SELECT COUNT(*) AS n,SUM(nominal) AS total FROM buku_kas WHERE cabang_id='${branch}' AND id_sesi_toko=?`
				)
				.bind(shiftId)
				.first();
			assert.equal(totals.n, 2);
			assert.equal(totals.total, 20000);
			if (testBrowser) {
				const completed = await db
					.prepare(
						"SELECT COUNT(*) AS n FROM buku_kas WHERE cabang_id=? AND id_sesi_toko=? AND preparation_state='done'"
					)
					.bind(branch, shiftId)
					.first();
				const replayPrepared = branch === 'berau' && quota === 'read';
				assert.equal(completed.n, replayPrepared ? 2 : 1);
				if (replayPrepared) {
					const replay = await db
						.prepare(
							'SELECT preparation_state FROM buku_kas WHERE cabang_id=? AND idempotency_key=?'
						)
						.bind(branch, 'kiosk:offline-racik-replay')
						.all();
					assert.deepEqual(replay.results, [{ preparation_state: 'done' }]);
					console.log(
						'racik: prepared replay visible on second device before D1 and projected once'
					);
				}
			}
			assert.equal(
				(
					await db
						.prepare(`SELECT stok FROM produk WHERE cabang_id='${branch}' AND id='juice'`)
						.first()
				).stok,
				18 - 2 * index
			);
		}
		const device = await post(branch, 'device/enroll', profile);
		const token = device.token;
		const { sid } = await post(branch, 'device/login', {
			token,
			username: profile.username,
			password
		});
		const fields = { branch, token, sid };
		await post(branch, 'quota', 'write');
		const backlogShift = await post(branch, 'device/shift-open', {
			...fields,
			id: 'backlog',
			openingCash: 0,
			pin: '9876'
		});
		assert.equal(backlogShift.status, 'opened');
		const pendingSales = await Promise.all(
			Array.from({ length: 12 }, (_, i) =>
				post(branch, 'device/sale', {
					...fields,
					id: `backlog-${i}`,
					shiftId: backlogShift.shift.id,
					productId: 'juice',
					qty: 1,
					unitPrice: 10000,
					payment: 'tunai',
					cash: 10000
				})
			)
		);
		assert.ok(pendingSales.every((sale) => sale.status === 'recorded'));
		assert.equal(new Set(pendingSales.map((sale) => sale.orderNumber)).size, 12);
		assert.equal(
			(
				await post(branch, 'device/shift-close', {
					...fields,
					id: backlogShift.shift.id,
					pin: '9876'
				})
			).status,
			'closed'
		);
		assert.equal((await post(branch, 'project', null)).failed, true);
		await post(branch, 'quota', null);
		const countBacklog = () =>
			db
				.prepare('SELECT COUNT(*) AS n FROM buku_kas WHERE cabang_id=? AND id_sesi_toko=?')
				.bind(branch, backlogShift.shift.id)
				.first('n');
		const readSummary = () =>
			db
				.prepare(
					`SELECT SUM(jumlah_transaksi) AS sales, SUM(jumlah_item) AS items,
					 SUM(penjualan_kotor) AS gross, SUM(penjualan_tunai) AS cash
					 FROM ringkasan_penjualan_harian WHERE cabang_id=?`
				)
				.bind(branch)
				.first();
		const before = await readSummary();
		assert.equal(await countBacklog(), 0);
		assert.deepEqual(await post(branch, 'project-aged', null), { ok: true });
		assert.equal(await countBacklog(), 2);
		const verifyRetry = await interruptSaleProjection(db, branch, post);
		assert.equal(await countBacklog(), 3);
		for (const expected of [5, 8, 11, 12, 12]) {
			assert.deepEqual(await post(branch, 'project-aged', null), { ok: true });
			assert.equal(await countBacklog(), expected);
		}
		assert.equal(await post(branch, 'projection-peek', null), null);
		await verifyRetry();
		assert.deepEqual(await readSummary(), {
			sales: before.sales + 12,
			items: before.items + 12,
			gross: before.gross + 120000,
			cash: before.cash + 120000
		});
		console.log(`coordinated-shift: ${branch} retry after lost D1 acknowledgement verified`);
		assert.equal(
			await db
				.prepare("SELECT stok FROM produk WHERE cabang_id=? AND id='juice'")
				.bind(branch)
				.first('stok'),
			4
		);
		await post(branch, 'fixture-catalog-retry-now', null);
		const expiring = new Date(Date.now() + 60 * 60 * 1000).toISOString();
		assert.equal(await post(branch, 'fixture-catalog', expiring), expiring);
		await post(branch, 'quota', 'read');
		assert.deepEqual(await post(branch, 'project', null), { ok: true });
		assert.equal(await post(branch, 'fixture-catalog', null), expiring);
		await post(branch, 'quota', null);
		assert.deepEqual(await post(branch, 'project', null), { ok: true });
		assert.equal(await post(branch, 'fixture-catalog', null), expiring, 'respect retry budget');
		await post(branch, 'fixture-catalog-retry-now', null);
		assert.deepEqual(await post(branch, 'project', null), { ok: true });
		assert.ok(
			Date.parse(await post(branch, 'fixture-catalog', null)) > Date.now() + 47 * 60 * 60 * 1000
		);
		await verifyCatatLedger(db, branch, post, dispatchPost, fields, profile, password);
		if (branch === 'samarinda') {
			const command = (input) => dispatchPost(`/${branch}/web-order?recovery`, { branch, input });
			const webOrder = {
				action: 'accept',
				orderId: 'ZT-ABC234',
				actorId: 'cashier-one',
				total: 10000,
				customerName: 'Uji web (ZT-ABC234)',
				lines: [{ productId: 'juice', qty: 1, unitPrice: 10000, portion: 'reguler', addOnIds: [] }]
			};
			assert.equal((await command(webOrder)).status, 409, 'requires an open coordinated shift');
			const opened = await post(branch, 'owner/shift-open', {
				branch,
				actorId: 'owner',
				id: 'web-pickup-local',
				openingCash: 0
			});
			assert.equal(opened.status, 'opened');
			assert.equal((await command({ ...webOrder, expiresAt: 1 })).status, 409);
			assert.equal((await command({ ...webOrder, total: 9000 })).status, 409);
			assert.equal(
				(await command({ ...webOrder, lines: [{ ...webOrder.lines[0], unitPrice: 9000 }] })).status,
				409
			);
			assert.equal(
				(
					await post(branch, 'device/sale', {
						...fields,
						id: 'web:ZT-ABC234',
						shiftId: 'web-pickup-local',
						productId: 'juice',
						qty: 1,
						unitPrice: 10000,
						payment: 'qris'
					})
				).status,
				'rejected'
			);
			const accepted = await Promise.all(
				[webOrder, { ...webOrder, actorId: 'cashier-two' }].map(async (input) => {
					const response = await command(input);
					assert.equal(response.status, 200);
					return response.json();
				})
			);
			assert.deepEqual(accepted.map(({ status }) => status).sort(), ['recorded', 'replayed']);
			assert.equal(accepted[0].orderNumber, accepted[1].orderNumber);
			const { sale, orderNumber } = accepted[0];
			assert.equal(sale.total, webOrder.total);
			assert.ok(Number.isSafeInteger(sale.committedAt) && sale.committedAt > 0);
			assert.deepEqual(accepted[1].sale, sale);
			const replay = { status: 'replayed', orderNumber, sale };
			assert.deepEqual(await (await command({ ...webOrder, expiresAt: 1 })).json(), replay);
			assert.deepEqual(
				await (await command({ action: 'reject', orderId: webOrder.orderId })).json(),
				replay
			);
			assert.deepEqual(await (await command({ action: 'reject', orderId: 'ZT-REJ234' })).json(), {
				status: 'rejected'
			});
			assert.deepEqual(await (await command({ ...webOrder, orderId: 'ZT-REJ234' })).json(), {
				status: 'rejected'
			});
			assert.equal(
				(await post(branch, 'device/session', fields)).shiftStatus.salesSummary.nonCashSales,
				10000
			);
			for (let tick = 0; tick < 2; tick++)
				assert.deepEqual(await post(branch, 'project', null), { ok: true });
			const projected = await db
				.prepare(
					'SELECT nominal, nomor_harian, waktu FROM buku_kas WHERE cabang_id=? AND idempotency_key=?'
				)
				.bind(branch, 'kiosk:web:ZT-ABC234')
				.all();
			assert.deepEqual(projected.results, [
				{
					nominal: 10000,
					nomor_harian: orderNumber,
					waktu: new Date(sale.committedAt).toISOString()
				}
			]);
			assert.equal(
				await db
					.prepare("SELECT stok FROM produk WHERE cabang_id=? AND id='juice'")
					.bind(branch)
					.first('stok'),
				3
			);
			assert.equal(
				(
					await post(branch, 'owner/shift-close', {
						branch,
						actorId: 'owner',
						id: 'web-pickup-local'
					})
				).status,
				'closed'
			);
			assert.deepEqual(await post(branch, 'project', null), { ok: true });
			console.log('coordinated-shift: web sale, replay, projection and stock verified');

			// Catalog command via DO: insert -> update price -> deactivate, all projected via permit.
			const catInsert = await dispatchPost(`/${branch}/owner/catalog?recovery`, {
				branch,
				input: {
					action: 'insert',
					rows: [
						{
							id: 'alpukat-do',
							nama: 'Jus Alpukat',
							harga: 22000,
							harga_jumbo: 27000,
							is_active: 1
						}
					]
				}
			});
			assert.equal(catInsert.status, 200);
			assert.deepEqual(await catInsert.json(), { ok: true, pending_sync: false });
			assert.deepEqual(
				{
					...(await db
						.prepare(
							"SELECT nama, harga, harga_jumbo, is_active FROM produk WHERE cabang_id=? AND id='alpukat-do'"
						)
						.bind(branch)
						.first())
				},
				{ nama: 'Jus Alpukat', harga: 22000, harga_jumbo: 27000, is_active: 1 }
			);
			const catUpdate = await dispatchPost(`/${branch}/owner/catalog?recovery`, {
				branch,
				input: {
					action: 'update',
					target: { id: 'alpukat-do' },
					fields: { harga: 23000 }
				}
			});
			assert.equal(catUpdate.status, 200);
			assert.equal(
				await db
					.prepare("SELECT harga FROM produk WHERE cabang_id=? AND id='alpukat-do'")
					.bind(branch)
					.first('harga'),
				23000
			);
			const catDeactivate = await dispatchPost(`/${branch}/owner/catalog?recovery`, {
				branch,
				input: { action: 'deactivate', id: 'alpukat-do' }
			});
			assert.equal(catDeactivate.status, 200);
			assert.equal(
				await db
					.prepare("SELECT is_active FROM produk WHERE cabang_id=? AND id='alpukat-do'")
					.bind(branch)
					.first('is_active'),
				0
			);
			console.log('coordinated-shift: DO catalog insert, update, deactivate verified');
		}
	}
	const recovery = (branch, action, input) => send(branch, action, input, '?recovery');
	if (branchOrigin) {
		const { exerciseBranchOrigin } = await import('./fixtures/kiosk-browser.mjs');
		const readTotals = async (branch) => ({
			...(await backends
				.get(branch)
				.db.prepare('SELECT COUNT(*) AS n, SUM(nominal) AS total FROM buku_kas WHERE cabang_id=?')
				.bind(branch)
				.first())
		});
		const before = new Map();
		for (const branch of backends.keys()) before.set(branch, await readTotals(branch));
		await exerciseBranchOrigin({
			backends,
			password,
			username: profile.username,
			setQuota: (branch, fault) => recovery(branch, 'quota', fault),
			verify: async (branches) => {
				for (const branch of branches) {
					assert.deepEqual(await recovery(branch, 'project', null), { ok: true });
					assert.equal(await recovery(branch, 'projection-peek', null), null);
					const previous = before.get(branch);
					const actual = await readTotals(branch);
					assert.deepEqual(actual, { n: previous.n + 1, total: previous.total + 10000 });
					assert.equal(
						await backends
							.get(branch)
							.db.prepare('SELECT COUNT(*) AS n FROM sesi_toko WHERE cabang_id=? AND is_active=1')
							.bind(branch)
							.first('n'),
						0
					);
					before.set(branch, actual);
				}
				assert.deepEqual(await readTotals('samarinda'), before.get('samarinda'));
			}
		});
		await recovery('samarinda', 'quota', null);
		console.log('branch-origin: read/write/both quota isolated behind one origin');
	}
	for (const [branch, { db }] of backends) {
		const post = recovery;
		if (process.argv.includes('--browser')) {
			await db
				.prepare(
					`INSERT INTO profil(id,cabang_id,username,password,role) VALUES ('fixture-owner','${branch}','pemilik-uji',?,'pemilik')`
				)
				.bind(profile.verifier)
				.run();
			const { exerciseKioskBrowser } = await import('./fixtures/kiosk-browser.mjs');
			await exerciseKioskBrowser({
				db,
				branch,
				username: 'pemilik-uji',
				password,
				rollback: true,
				bridge: async (path, body) => {
					if (path === '/device/enroll') {
						assert.equal(body.userId, 'fixture-owner');
						assert.equal(body.username, 'pemilik-uji');
						return dispatchPost(`/${branch}${path}?recovery`, body);
					}
					if (path !== '/projection/rollback-production')
						return Response.json({ ok: false }, { status: 404 });
					assert.deepEqual(body, { branch });
					try {
						const response = await dispatchPost(`/${branch}/rollback?recovery`, body);
						const outcome = await response.json();
						if (outcome.failed || !response.ok) console.error(`${branch}: ${outcome.error}`);
						return Response.json(outcome, { status: response.status });
					} catch (cause) {
						console.error(`${branch}: bridge rollback lokal gagal`, cause);
						throw cause;
					}
				}
			});
		} else {
			assert.deepEqual(await post(branch, 'rollback', null), {
				ok: true,
				status: 'rolled-back'
			});
		}
		assert.deepEqual(await post(branch, 'rollback', null), { ok: true, status: 'rolled-back' });
		assert.match((await post(branch, 'activate', null)).error, /snapshot stok lama/);
		assert.equal(
			await db
				.prepare(`SELECT cabang_id FROM kiosk_shift_cutover WHERE cabang_id='${branch}'`)
				.first(),
			null
		);
		await db
			.prepare(
				`INSERT INTO sesi_toko(id,cabang_id,waktu_buka,kas_awal,is_active) VALUES ('legacy-after-rollback','${branch}','2026-01-01T00:00:00Z',0,1)`
			)
			.run();
		console.log(`coordinated-shift: ${branch} quota recovery and rollback verified`);
	}
	console.log('coordinated-shift: quota recovery and rollback verified on local workerd');
} finally {
	try {
		await runtime?.dispose();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
