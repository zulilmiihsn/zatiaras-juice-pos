import assert from 'node:assert/strict';
import { publicOrigin, backendOrigin } from './topology.mjs';

export async function openCoordinatedShift({
	owner,
	branch,
	password,
	other,
	readyOrigin,
	relayKeys,
	runtime
}) {
	const shiftId = 'shift-fixture';
	const control = '/api/sesi-toko?control=1';
	const controlStatus = async () => {
		const response = await owner.fetch(control);
		assert.equal(response.status, 200);
		return response.json();
	};
	const pinProtected = branch === 'berau';
	// Pemilik selalu bebas PIN toko saat buka/tutup shift; PIN hanya untuk kasir.
	const beforeShift = { source: 'kiosk', pinRequired: false, shift: { state: 'closed' } };
	assert.deepEqual(await controlStatus(), beforeShift);
	const freshOwnerToken = (await (await owner.fetch('/api/csrf')).json()).token;
	const shiftHeaders = {
		'content-type': 'application/json',
		'x-csrf-token': freshOwnerToken,
		origin: publicOrigin
	};
	if (pinProtected) {
		const reset = (ownerPassword, url = control, headers = shiftHeaders) =>
			owner.fetch(url, {
				method: 'PUT',
				headers,
				body: JSON.stringify({ password: ownerPassword, newPin: '6825' })
			});
		assert.equal(
			(await reset(password, control, { 'content-type': 'application/json' })).status,
			403
		);
		assert.equal((await reset(password, `${control}&branch=${other}`)).status, 403);
		assert.equal((await reset('wrong-owner-password')).status, 403);
		const result = await reset(password);
		assert.equal(result.status, 200);
		assert.deepEqual(await result.json(), { ok: true });
		assert.deepEqual(await controlStatus(), beforeShift);
	}
	const ownerShift = async (method, body, expected) => {
		const response = await owner.fetch(control, {
			method,
			headers: shiftHeaders,
			body: JSON.stringify(body)
		});
		assert.equal(response.status, 200, `${branch}: ${method} ${await response.clone().text()}`);
		assert.deepEqual(await response.json(), { ok: true, status: expected });
	};
	await ownerShift('POST', { id: shiftId, openingCash: 100000 }, 'opened');
	await ownerShift('POST', { id: shiftId, openingCash: 100000 }, 'replayed');
	assert.equal((await controlStatus()).shift.id, shiftId);
	const readiness = '/internal/release/readiness';
	const relayHeaders = {
		'x-zatiaras-relay-key': relayKeys[branch],
		'x-zatiaras-relay-branch': branch
	};
	assert.equal((await owner.fetch(readiness)).status, 404);
	assert.equal((await runtime.dispatchFetch(backendOrigin(branch) + readiness)).status, 401);
	assert.equal(
		(
			await runtime.dispatchFetch(readyOrigin + readiness, {
				headers: { 'x-zatiaras-relay-key': relayKeys.berau, 'x-zatiaras-relay-branch': 'berau' }
			})
		).status,
		404
	);
	const probe = await runtime.dispatchFetch(backendOrigin(branch) + readiness, {
		headers: relayHeaders
	});
	assert.equal(probe.status, 204);
	assert.equal(probe.headers.get('x-zpos-live-refresh-ready'), 'yes');
	assert.equal(probe.headers.get('x-zpos-coordinator-shift'), 'open');
	assert.equal((await controlStatus()).shift.id, shiftId);
	return { shiftId, shiftHeaders, controlStatus, ownerShift, control };
}

export async function verifyCashierSale({
	owner,
	rolling,
	browser,
	shiftId,
	branch,
	other,
	ownerPayload
}) {
	const saleId = 'sale-fixture';
	const kioskApi = '/api/pos/kiosk';
	const ownerKiosk = await owner.fetch(kioskApi);
	assert.equal(ownerKiosk.status, rolling ? 401 : 200);
	const ownerScope = await ownerKiosk.json();
	const kiosk = await browser.fetch(kioskApi);
	assert.equal(kiosk.status, 200);
	assert.equal(kiosk.headers.get('cache-control'), 'private, no-store');
	const { userId, shiftStatus } = await kiosk.json();
	assert.equal(shiftStatus.id, shiftId);
	const requestBody = {
		expectedBranch: branch,
		expectedUserId: userId,
		sale: {
			id: saleId,
			shiftId,
			payment: 'tunai',
			cash: 10000,
			lines: [{ productId: 'juice', qty: 1, unitPrice: 10000, portion: 'reguler', addOnIds: [] }]
		}
	};
	const cashierToken = (await (await browser.fetch('/api/csrf')).json()).token;
	const cashierPost = (body, csrf = cashierToken) =>
		browser.fetch(kioskApi, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
			body: JSON.stringify(body)
		});
	assert.equal((await cashierPost(requestBody, '')).status, 403);
	assert.equal((await cashierPost({ ...requestBody, expectedBranch: other })).status, 409);
	assert.equal(
		(await cashierPost({ ...requestBody, expectedUserId: 'not-the-cashier' })).status,
		401
	);
	// Satu dari tiga cabang juga menguji rantai Android lewat gateway dan sesi pemilik.
	if (!rolling && branch === 'samarinda') {
		const endpoint = kioskApi + '/replacement';
		const ownerCatalog = await owner.fetch(endpoint);
		assert.equal(ownerCatalog.status, 200, await ownerCatalog.clone().text());
		const catalog = await ownerCatalog.json();
		assert.equal(catalog.branch, branch);
		assert.ok(
			catalog.products.some((product) => product.id === 'juice' && product.harga === 10000)
		);
		assert.ok(!JSON.stringify(catalog).includes('price_token'));
		const original = {
			...requestBody.sale,
			id: 'sale-offline-original',
			lines: [{ ...requestBody.sale.lines[0], unitPrice: 9000 }]
		};
		const posted = { ...requestBody, sale: original, offlineLedger: true };
		const rejected = await cashierPost(posted);
		assert.equal(rejected.status, 409);
		assert.equal(rejected.headers.get('X-Zpos-Rejected-Sale'), original.id);
		const request = {
			cashierId: userId,
			sale: original,
			corrected: requestBody.sale,
			reason: 'Harga jus disesuaikan dengan struk'
		};
		const send = (actor, csrf, extra = {}) =>
			actor.fetch(endpoint, {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
				body: JSON.stringify({ ...request, ...extra })
			});
		assert.equal((await send(browser, cashierToken)).status, 403);
		assert.equal((await send(owner, '')).status, 403);
		const auth = (await (await owner.fetch('/api/csrf')).json()).token;
		assert.equal((await send(owner, auth, { cashierId: 'other-cashier' })).status, 404);
		const correction = await send(owner, auth);
		assert.equal(correction.status, 200, await correction.clone().text());
		const proof = await correction.json();
		assert.equal(proof.status, 'replaced');
		assert.equal(proof.actorId, ownerPayload.user.id);
		assert.equal(proof.originalSaleId, original.id);
		assert.equal(proof.receiptId, saleId);
		assert.equal(proof.receipt.total_amount, 10000);
		assert.deepEqual(await (await send(owner, auth)).json(), proof);
		const lookup = await cashierPost({
			expectedBranch: branch,
			expectedUserId: userId,
			lookup: { sale: original }
		});
		assert.equal(lookup.status, 200);
		assert.deepEqual(await lookup.json(), proof);
		assert.deepEqual(await (await cashierPost(posted)).json(), proof);
	}
	const sale = await cashierPost(requestBody);
	assert.equal(sale.status, 200, `${branch}: penjualan`);
	const recorded = await sale.json();
	assert.equal(recorded.receiptId, saleId);
	const retry = await cashierPost(requestBody);
	assert.equal(retry.status, 200);
	assert.deepEqual(await retry.json(), recorded);
	assert.equal(
		(await cashierPost({ ...requestBody, sale: { ...requestBody.sale, cash: 11000 } })).status,
		409
	);
	return { ownerScope, userId, requestBody, cashierPost, kioskApi, recorded, cashierToken };
}

export async function verifyCustomSale({ branch, requestBody, cashierPost, saleCount }) {
	let nonCashSales = 0;
	const customLine = {
		customName: 'Es kelapa',
		qty: 2,
		unitPrice: 5000,
		portion: 'reguler',
		addOnIds: []
	};
	const customTotal = branch === 'berau' ? customLine.qty * customLine.unitPrice : 0;
	if (branch === 'berau') {
		const qris = {
			...requestBody,
			sale: {
				...requestBody.sale,
				id: 'pos-qris-fixture',
				payment: 'qris',
				customerName: 'Pelanggan Uji',
				lines: [
					...requestBody.sale.lines.map((line) => ({ ...line, gula: 'less', catatan: 'Uji' })),
					customLine
				]
			}
		};
		assert.equal((await cashierPost(qris)).status, 400);
		qris.sale.qrisConfirmed = true;
		const response = await cashierPost(qris);
		assert.equal(response.status, 200, await response.clone().text());
		const recorded = await response.json();
		assert.equal(recorded.receipt.customer_name, 'Pelanggan Uji');
		assert.equal(recorded.receipt.items[0].gula, 'less');
		assert.equal(recorded.receipt.items[0].catatan, 'Uji');
		assert.equal(recorded.receipt.items[1].nama, customLine.customName);
		assert.equal(recorded.receipt.total_amount, 10000 + customTotal);
		assert.deepEqual(await (await cashierPost(qris)).json(), recorded);
		saleCount++;
		nonCashSales = 10000 + customTotal;
	}
	return { customTotal, nonCashSales, customLine, saleCount };
}
