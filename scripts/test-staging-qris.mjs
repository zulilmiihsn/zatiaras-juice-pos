import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
const branches = {
	samarinda: ['juanda', '96a8e5a4a22c86471601c5a0baf4ce43', '1a9835ed-5aee-4709-995b-a8fb19434ebc'],
	balikpapan: [
		'kutilang',
		'8c469206bd25da54cc616e07a90570df',
		'6fc52b12-edc4-4b57-951a-125df29c0fc6'
	],
	berau: [
		'merah-delima',
		'd4eed39e0b9f2c724077dd2a80918c76',
		'9705ebd7-574e-4caa-ac48-78692cb04c99'
	]
};
const branch = process.env.BRANCH;
assert.ok(Object.hasOwn(branches, branch), 'BRANCH tidak dikenal');
const [outlet, account, database] = branches[branch];
const origin = 'https://zatiaraspos-staging.pages.dev';
const base = `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}`;
const apiToken = process.env[`BRANCH_CF_TOKEN_${branch.toUpperCase()}`];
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
assert.equal(meta.name, `zpos-${branch}-staging`);
const [state] = await query(
	"SELECT (SELECT mode FROM stock_policy WHERE cabang_id=?) AS mode,(SELECT count(*) FROM sesi_toko WHERE cabang_id=? AND is_active=1) AS shifts,(SELECT stok FROM produk WHERE cabang_id=? AND id='juice') AS stock",
	[branch, branch, branch]
);
assert.equal(state.mode, 'tracked');
assert.equal(state.shifts, 0, 'Shift staging masih terbuka');
// Each passing run sells one unit, so the test orders whatever is left.
// shortcut: the fixture runs out after 10 runs; restock product `juice` on staging then.
assert.ok(state.stock >= 1 && state.stock <= 10, `Stok uji di luar 1-10: ${state.stock}`);
const stockLeft = state.stock;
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
const website = 'https://zatiarasjuice-staging.zulilmiihsn.workers.dev';
async function stock(body) {
	return checked(
		await fetch(`${origin}/api/public/web-orders/stock?outlet=${outlet}`, {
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
let orderId;
let cancelled = false;
let csrf;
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
	csrf = token;
	const scope = { expectedBranch: branch, expectedUserId: id };
	const action = (method, body) =>
		call('/api/pos/kiosk', {
			method,
			headers: { 'content-type': 'application/json', 'x-csrf-token': token },
			body: JSON.stringify({ ...scope, ...body })
		});
	await checked(await action('PATCH', { action: 'open', id, openingCash: 0 }), 'Buka shift');
	opened = true;
	await checked(await call('/api/antrean/web'), 'Antrean web POS');
	assert.equal((await stock({ items: [line(stockLeft)], held: [], heldIds: [] })).available, true);
	const checkoutKey = randomUUID();
	const checkoutBody = JSON.stringify({
		outletId: outlet,
		name: 'Uji Checkout Staging',
		pickupChoiceId: 'now',
		items: [{ posProductId: 'juice', qty: stockLeft, expectedUnitPrice: 10000 }]
	});
	const checkout = () =>
		fetch(`${website}/api/orders`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'idempotency-key': checkoutKey },
			body: checkoutBody,
			signal: AbortSignal.timeout(20000)
		});
	const order = await checked(await checkout(), 'Checkout website staging');
	orderId = order.id;
	assert.equal(order.state, 'AWAITING_CASHIER');
	assert.equal((await checked(await checkout(), 'Retry checkout')).id, orderId);
	assert.equal((await stock({ items: [line(1)], held: [], heldIds: [] })).available, false);
	assert.equal(
		(await checked(await fetch(`${website}/api/orders/${orderId}`), 'Status website')).state,
		'AWAITING_CASHIER'
	);
	const sale = { id: `${id}-sale`, shiftId: id, payment: 'tunai', cash: 10000, lines: [line(1)] };
	const response = await action('POST', { sale });
	const body = await response.json();
	assert.equal(response.status, 409, JSON.stringify(body));
	assert.match(body.message, /stok/i);
	assert.equal(response.headers.get('x-zpos-rejected-sale'), sale.id);
	console.log(`${branch}: checkout dan retry berhasil, stok tertahan, penjualan kasir ditolak.`);
	await checked(
		await call(`/api/antrean/web/${orderId}/tolak`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
			body: '{}'
		}),
		'Pembatalan POS'
	);
	cancelled = true;
	assert.equal(
		(await checked(await fetch(`${website}/api/orders/${orderId}`), 'Status dibatalkan')).state,
		'CANCELLED'
	);
	assert.equal((await stock({ items: [line(stockLeft)], held: [], heldIds: [] })).available, true);
	console.log(`${branch}: status dibatalkan dan stok kembali tersedia.`);

	const acceptedOrder = await checked(
		await fetch(`${website}/api/orders`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() },
			body: JSON.stringify({
				outletId: outlet,
				name: 'Uji Checkout Staging',
				pickupChoiceId: 'now',
				items: [{ posProductId: 'juice', qty: 1, expectedUnitPrice: 10000 }]
			}),
			signal: AbortSignal.timeout(20000)
		}),
		'Checkout untuk penerimaan POS'
	);
	orderId = acceptedOrder.id;
	cancelled = false;
	const accept = () =>
		call(`/api/antrean/web/${orderId}/terima`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
			body: '{}'
		});
	const accepted = await checked(await accept(), 'Penerimaan POS');
	cancelled = true;
	const replay = await checked(await accept(), 'Retry penerimaan POS');
	assert.equal(replay.data.nomor_harian, accepted.data.nomor_harian);
	assert.equal(replay.data.idempotent, true);
	assert.equal(
		(await checked(await fetch(`${website}/api/orders/${orderId}`), 'Status diproses')).state,
		'PREPARING'
	);
	let projected;
	const deadline = Date.now() + 60000;
	do {
		[projected] = await query(
			'SELECT preparation_revision FROM buku_kas WHERE cabang_id=? AND idempotency_key=?',
			[branch, `kiosk:web:${orderId}`]
		);
		if (!projected) await new Promise((resolve) => setTimeout(resolve, 1000));
	} while (!projected && Date.now() < deadline);
	assert.ok(projected, 'Penjualan staging belum terproyeksi');
	await checked(
		await call('/api/antrean/status', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
			body: JSON.stringify({
				idempotency_key: `kiosk:web:${orderId}`,
				target: 'done',
				expected_revision: projected.preparation_revision
			})
		}),
		'Selesaikan pesanan POS'
	);
	let state;
	for (let attempt = 0; attempt < 15; attempt++) {
		state = (await checked(await fetch(`${website}/api/orders/${orderId}`), 'Status siap')).state;
		if (state === 'READY') break;
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	assert.equal(state, 'READY');
	await checked(
		await fetch(`${website}/api/pos/orders/${orderId}/state`, {
			method: 'POST',
			headers: { authorization: `Bearer ${webToken}`, 'content-type': 'application/json' },
			body: JSON.stringify({ outletId: outlet, to: 'COMPLETED' })
		}),
		'Pesanan selesai diambil'
	);
	assert.equal(
		(await checked(await fetch(`${website}/api/orders/${orderId}`), 'Status selesai')).state,
		'COMPLETED'
	);
	console.log(`${branch}: penerimaan simulasi, retry idempoten, siap, dan selesai terverifikasi.`);
} finally {
	try {
		if (orderId && !cancelled) {
			await checked(
				await call(`/api/antrean/web/${orderId}/tolak`, {
					method: 'POST',
					headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
					body: '{}'
				}),
				'Pembatalan cleanup POS'
			);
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
