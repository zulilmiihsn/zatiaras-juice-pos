import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
const branch = 'balikpapan';
const account = '8c469206bd25da54cc616e07a90570df';
const database = '6fc52b12-edc4-4b57-951a-125df29c0fc6';
const origin = 'https://zatiaraspos-staging.pages.dev';
const base = `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}`;
const apiToken = process.env.BRANCH_CF_TOKEN_BALIKPAPAN;
const webToken = process.env.STAGING_WEB_ORDERS_TOKEN;
assert.ok(apiToken && webToken);
async function cloud(path, body) {
	const response = await fetch(base + path, {
		method: body ? 'POST' : 'GET',
		headers: { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' },
		body: body && JSON.stringify(body),
		signal: AbortSignal.timeout(20000)
	});
	const data = await response.json();
	if (!response.ok || !data.success) throw Error(`Cloudflare HTTP ${response.status}`);
	return data.result;
}
async function query(sql, params = []) {
	const [result] = await cloud('/query', { sql, params });
	assert.equal(result.success, true);
	return result.results;
}
const meta = await cloud('');
assert.equal(meta.uuid, database);
assert.equal(meta.name, 'zpos-balikpapan-staging');
const [state] = await query(
	"SELECT (SELECT mode FROM stock_policy WHERE cabang_id=?) AS mode,(SELECT count(*) FROM sesi_toko WHERE cabang_id=? AND is_active=1) AS shifts,(SELECT stok FROM produk WHERE cabang_id=? AND id='juice') AS stock",
	[branch, branch, branch]
);
assert.deepEqual(state, { mode: 'tracked', shifts: 0, stock: 10 });
const id = `qrtest-${randomUUID()}`;
const password = randomBytes(24).toString('hex');
const cookies = new Map();
async function call(path, init = {}) {
	const headers = new Headers(init.headers);
	if (init.method) headers.set('origin', origin);
	headers.set('cookie', [...cookies].map(([key, value]) => `${key}=${value}`).join('; '));
	const response = await fetch(origin + path, {
		...init,
		headers,
		redirect: 'manual',
		signal: AbortSignal.timeout(15000)
	});
	for (const header of response.headers.getSetCookie()) {
		const pair = header.split(';', 1)[0];
		const i = pair.indexOf('=');
		cookies.set(pair.slice(0, i), pair.slice(i + 1));
	}
	return response;
}
async function checked(response, label) {
	const body = await response.json().catch(() => ({}));
	if (!response.ok) throw Error(`${label} HTTP ${response.status}: ${JSON.stringify(body)}`);
	return body;
}
const line = (qty) => ({
	productId: 'juice',
	qty,
	unitPrice: 10000,
	portion: 'reguler',
	addOnIds: []
});
const reservation = {
	orderId: `ZT-${Array.from(crypto.getRandomValues(new Uint8Array(6)), (n) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[n % 32]).join('')}`,
	token: randomUUID(),
	expiresAt: Date.now() + 120000
};
async function stock(body) {
	return checked(
		await fetch(`${origin}/api/public/web-orders/stock?outlet=kutilang`, {
			method: 'POST',
			headers: { authorization: `Bearer ${webToken}`, 'content-type': 'application/json' },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(15000)
		}),
		'Pemeriksaan stok'
	);
}
await query('INSERT INTO profil (id,cabang_id,username,password,role) VALUES(?,?,?,?,?)', [
	id,
	branch,
	id,
	await bcrypt.hash(password, 10),
	'kasir'
]);
let opened = false;
let attempted = false;
try {
	let { token } = await checked(await call('/api/csrf'), 'CSRF');
	await checked(
		await call('/api/veriflogin', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-csrf-token': token },
			body: JSON.stringify({ branch, username: id, password })
		}),
		'Login'
	);
	token = (await checked(await call('/api/csrf'), 'CSRF kasir')).token;
	const scope = { expectedBranch: branch, expectedUserId: id };
	const action = (method, body) =>
		call('/api/pos/kiosk', {
			method,
			headers: { 'content-type': 'application/json', 'x-csrf-token': token },
			body: JSON.stringify({ ...scope, ...body })
		});
	await checked(await action('PATCH', { action: 'open', id, openingCash: 0 }), 'Buka shift');
	opened = true;
	attempted = true;
	const held = await stock({ items: [line(10)], held: [], heldIds: [], reservation });
	assert.equal(held.available, true);
	assert.equal(held.reservedOrderId, reservation.orderId);
	const sale = { id: `${id}-sale`, shiftId: id, payment: 'tunai', cash: 10000, lines: [line(1)] };
	const response = await action('POST', { sale });
	const body = await response.json();
	assert.equal(response.status, 409, JSON.stringify(body));
	assert.match(body.message, /stok/i);
	assert.equal(response.headers.get('x-zpos-rejected-sale'), sale.id);
	console.log('Balikpapan: reservasi dikonfirmasi dan penjualan kasir ditolak.');
} finally {
	try {
		if (attempted) {
			assert.equal((await stock({ release: reservation })).available, true);
			assert.equal((await stock({ items: [line(10)], held: [], heldIds: [] })).available, true);
			console.log('Balikpapan: reservasi dilepas dan stok kembali tersedia.');
		}
	} finally {
		try {
			if (opened) {
				const { token } = await checked(await call('/api/csrf'), 'CSRF tutup shift');
				await checked(
					await call('/api/pos/kiosk', {
						method: 'PATCH',
						headers: { 'content-type': 'application/json', 'x-csrf-token': token },
						body: JSON.stringify({
							expectedBranch: branch,
							expectedUserId: id,
							action: 'close',
							id,
							confirm: true
						})
					}),
					'Tutup shift'
				);
			}
		} finally {
			await query('DELETE FROM auth_sessions WHERE user_id=?', [id]);
			await query('DELETE FROM profil WHERE id=? AND cabang_id=?', [id, branch]);
		}
	}
}
