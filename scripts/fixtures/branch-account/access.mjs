import assert from 'node:assert/strict';
import { branches, publicOrigin } from './topology.mjs';
import { randomUUID } from 'node:crypto';

export async function verifyInternalEndpoints({ branch, stockToken, runtime, browser }) {
	const outletId = { samarinda: 'juanda', berau: 'merah-delima', balikpapan: 'kutilang' }[branch];
	const headers = { authorization: 'Bearer ' + stockToken, 'content-type': 'application/json' };
	const menu = await runtime.dispatchFetch(publicOrigin + '/api/public/menu?outlet=' + outletId, {
		headers
	});
	assert.equal(menu.status, 200, 'menu ' + branch);
	const { stockMode } = await menu.json();
	assert.ok(stockMode === 'tracked' || stockMode === 'ignored');
	const line = (qty) => ({
		productId: 'juice',
		qty,
		unitPrice: 10000,
		portion: 'reguler',
		addOnIds: []
	});
	for (const [qty, held] of [
		[5, 0],
		[6, 0],
		[4, 2],
		[3, 2],
		[5, 0]
	]) {
		const response = await runtime.dispatchFetch(
			publicOrigin + '/api/public/web-orders/stock?outlet=' + outletId,
			{
				method: 'POST',
				headers,
				body: JSON.stringify({
					items: [line(qty)],
					held: held ? [[line(held)]] : []
				})
			}
		);
		assert.equal(response.status, 200, 'cek stok ' + branch);
		assert.deepEqual(await response.json(), {
			ok: true,
			outletId,
			available: stockMode === 'ignored' || qty + held <= 5
		});
	}
	if (stockMode === 'tracked') {
		const reservation = {
			orderId: 'ZT-ABC234',
			token: randomUUID(),
			expiresAt: Date.now() + 1_800_000
		};
		const stock = async (body) => {
			const response = await runtime.dispatchFetch(
				publicOrigin + '/api/public/web-orders/stock?outlet=' + outletId,
				{ method: 'POST', headers, body: JSON.stringify(body) }
			);
			assert.equal(response.status, 200, branch + ' ' + (await response.clone().text()));
			return response.json();
		};
		const remaining = async () => {
			const response = await browser.fetch('/api/pos/catalog');
			assert.equal(response.status, 200, branch + ' ' + (await response.clone().text()));
			const catalog = await response.json();
			assert.ok(!JSON.stringify(catalog).includes(reservation.token));
			return catalog.products.find((p) => p.id === 'juice').stok;
		};
		assert.equal(
			(await stock({ items: [line(5)], held: [], heldIds: [], reservation })).reservedOrderId,
			reservation.orderId
		);
		assert.equal((await stock({ items: [line(1)], held: [] })).available, false);
		assert.equal(await remaining(), 0);
		assert.equal((await stock({ release: reservation })).available, true);
		assert.equal(await remaining(), 5);
	}
}

export async function verifyCashierLogin({
	password,
	branch,
	rolling,
	db,
	browserCaller,
	unavailableBackend
}) {
	const browser = browserCaller();
	const anonymous = await browser.fetch('/api/perangkat-kasir');
	assert.equal(anonymous.status, 401);
	await anonymous.body?.cancel();
	const csrf = await browser.fetch('/api/csrf');
	assert.equal(csrf.status, 200);
	const { token } = await csrf.json();
	const loginTo = (target) =>
		browser.fetch('/api/veriflogin', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-csrf-token': token },
			body: JSON.stringify({ branch: target, username: 'kasir', password })
		});
	if (unavailableBackend) {
		const down = await loginTo('berau');
		assert.equal(down.status, 503);
		assert.equal(await down.text(), 'Backend is down');
	}
	const login = await loginTo(branch);
	assert.equal(login.status, 200, `${branch}: login ${await login.clone().text()}`);
	const loginPayload = await login.json();
	if (!rolling) {
		assert.equal(loginPayload.success, true);
		assert.equal(loginPayload.cashierPos, true);
		assert.equal(loginPayload.user.role, 'kasir');
		const session = await browser.fetch('/api/session');
		assert.equal(session.status, 200);
		assert.equal((await session.json()).user.role, 'kasir');
		assert.equal((await browser.fetch('/laporan')).status, 200);
		assert.ok(
			!browser.cookies.get('zatiaras_pos_sid'),
			'Web checkout must not require a second login cookie'
		);
		const mainId = browser.cookies.get('zatiaras_sid');
		const deviceKey = 'zatiaras_kiosk_' + branch;
		const device = browser.cookies.get(deviceKey);
		assert.ok(mainId && device);
		browser.cookies.delete(deviceKey);
		assert.equal((await browser.fetch('/api/pos/kiosk')).status, 409);
		browser.cookies.set(deviceKey, device);
		browser.cookies.set('zatiaras_sid', branch + '.' + randomUUID());
		assert.equal((await browser.fetch('/api/pos/kiosk')).status, 401);
		browser.cookies.set('zatiaras_sid', mainId);
		const now = Date.now();
		await db
			.prepare('UPDATE auth_sessions SET created_at=?,expires_at=? WHERE id=?')
			.bind(now - 7 * 3600000, now + 3600000, mainId)
			.run();
		const renewed = await browser.fetch('/api/session');
		assert.equal(renewed.status, 200);
		const expiry = await db
			.prepare('SELECT expires_at FROM auth_sessions WHERE id=?')
			.bind(mainId)
			.first('expires_at');
		assert.ok(expiry > now + 5 * 3600000);
		const current = await browser.fetch('/api/pos/kiosk');
		assert.equal(current.status, 200);
		assert.equal((await current.json()).expiresAt, expiry);
	} else assert.deepEqual(loginPayload, { success: true, scope: 'operasional' });
	return { browser };
}

export async function verifyClosedShiftGuards({ browser, rolling, branch }) {
	const closedSession = await browser.fetch('/api/pos/kiosk');
	assert.equal(closedSession.status, 200);
	const closedCatalog = await closedSession.json();
	assert.deepEqual(closedCatalog.shiftStatus, { state: 'closed' });
	assert.ok(
		closedCatalog.products.some((product) => product.id === 'juice'),
		'Kasir harus bisa melihat katalog saat toko tutup'
	);
	const closedToken = (await (await browser.fetch('/api/csrf')).json()).token;
	if (!rolling) {
		const control = await browser.fetch('/api/pos/kiosk?shift=1');
		assert.equal(control.status, 200);
		assert.deepEqual(await control.json(), {
			source: 'kiosk',
			shift: { state: 'closed' },
			pinRequired: closedCatalog.pinRequired,
			cashierIdentity: { branch, userId: closedCatalog.userId }
		});
		const input = {
			action: 'open',
			id: 'untrusted-shift',
			openingCash: 100000,
			expectedBranch: branch,
			expectedUserId: 'not-the-cashier'
		};
		const untrustedShift = (token) =>
			browser.fetch('/api/pos/kiosk', {
				method: 'PATCH',
				headers: { 'content-type': 'application/json', 'x-csrf-token': token },
				body: JSON.stringify(input)
			});
		assert.equal((await untrustedShift('')).status, 403);
		assert.equal((await untrustedShift(closedToken)).status, 401);
	}
	const closedCheckout = await browser.fetch('/api/pos/kiosk', {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'x-csrf-token': closedToken },
		body: JSON.stringify({
			expectedBranch: branch,
			expectedUserId: closedCatalog.userId,
			sale: {
				id: 'sale-while-closed',
				shiftId: 'not-open',
				payment: 'tunai',
				cash: 10000,
				lines: [{ productId: 'juice', qty: 1, unitPrice: 10000, portion: 'reguler', addOnIds: [] }]
			}
		})
	});
	assert.equal(closedCheckout.status, 409);
	assert.equal(closedCheckout.headers.get('X-Zpos-Rejected-Sale'), 'sale-while-closed');
	assert.match((await closedCheckout.json()).message, /Shift aktif sudah berubah/);
	const forbidden = await browser.fetch('/api/perangkat-kasir');
	assert.equal(forbidden.status, rolling ? 401 : 403);
	await forbidden.body?.cancel();
}

export async function verifyOwnerAccess({ branch, password, rolling, browser, browserCaller }) {
	const owner = browserCaller();
	const ownerToken = (await (await owner.fetch('/api/csrf')).json()).token;
	const ownerLogin = await owner.fetch('/api/veriflogin', {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'x-csrf-token': ownerToken },
		body: JSON.stringify({ branch, username: 'pemilik', password })
	});
	assert.equal(ownerLogin.status, 200);
	const ownerPayload = await ownerLogin.json();
	assert.equal(ownerPayload.user.role, 'pemilik');
	if (!rolling) assert.equal(ownerPayload.cashierPos, true);
	const other = branches.find((target) => target !== branch);
	const foreign = await owner.fetch(`/api/perangkat-kasir?branch=${other}`);
	assert.equal(foreign.status, 403);
	await foreign.body?.cancel();
	const statusResponse = await owner.fetch('/api/perangkat-kasir');
	assert.equal(statusResponse.status, 200);
	assert.equal(statusResponse.headers.get('cache-control'), 'no-store');
	assert.deepEqual(await statusResponse.json(), { shift: 'closed', pending: 0, paused: false });
	assert.match(browser.cookies.get('__Host-zatiaras_branch'), new RegExp(`^${branch}\\.`));
	const assertRetiredRoute = async () => {
		for (const response of [
			await browser.fetch('/operasional'),
			await browser.fetch('/%6fperasional'),
			await browser.fetch('/operasional?/sale', {
				method: 'POST',
				headers: { origin: publicOrigin },
				body: new URLSearchParams({ id: 'retired-fixture' })
			})
		]) {
			assert.equal(response.status, 404);
			assert.equal(response.headers.has('location'), false);
			await response.body?.cancel();
		}
	};
	if (!rolling) await assertRetiredRoute();
	return { owner, other, ownerPayload, assertRetiredRoute };
}
