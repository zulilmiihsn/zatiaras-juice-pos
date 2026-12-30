import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';

const account = '8c469206bd25da54cc616e07a90570df';
const database = '6fc52b12-edc4-4b57-951a-125df29c0fc6';
const origin = 'https://zatiaraspos-staging.pages.dev';
const branch = 'balikpapan';
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
const base = `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}`;
const token = process.env.BRANCH_CF_TOKEN_BALIKPAPAN;
assert.ok(token);
async function cloud(path, body) {
	const r = await fetch(base + path, {
		method: body ? 'POST' : 'GET',
		headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
		body: body && JSON.stringify(body),
		signal: AbortSignal.timeout(20000)
	});
	const data = await r.json();
	if (!r.ok || !data.success) throw Error(`Cloudflare ${r.status}: ${JSON.stringify(data.errors)}`);
	return data.result;
}
async function query(sql, params = []) {
	const [r] = await cloud('/query', { sql, params });
	if (!r.success) throw Error('D1 query gagal');
	return r.results;
}
const meta = await cloud('');
assert.equal(meta.uuid, database);
assert.equal(meta.name, 'zpos-balikpapan-staging');
const [shift] = await query(
	'SELECT COUNT(*) AS n FROM sesi_toko WHERE cabang_id=? AND is_active=1',
	[branch]
);
assert.equal(shift.n, 0, 'Shift staging masih terbuka');
const [policy] = await query('SELECT mode,revision FROM stock_policy WHERE cabang_id=?', [branch]);
if (policy?.mode === 'tracked') {
	console.log('Balikpapan sudah aktif');
	process.exit(0);
}
assert.equal(policy?.mode, 'ignored');
const [synthetic] = await query(
	"SELECT id,nama,is_active,lacak_stok,lacak_bahan FROM produk WHERE cabang_id=? AND id='juice'",
	[branch]
);
assert.deepEqual(synthetic, {
	id: 'juice',
	nama: 'Jus Uji',
	is_active: 1,
	lacak_stok: 1,
	lacak_bahan: 0
});
const id = `stage-recount-${randomUUID()}`,
	password = randomBytes(24).toString('hex');
const cookies = new Map();
async function call(path, init = {}) {
	const h = new Headers(init.headers);
	if (init.method) h.set('origin', origin);
	h.set('cookie', [...cookies].map(([k, v]) => `${k}=${v}`).join('; '));
	const r = await fetch(origin + path, {
		...init,
		headers: h,
		redirect: 'manual',
		signal: AbortSignal.timeout(30000)
	});
	for (const header of r.headers.getSetCookie()) {
		const p = header.split(';', 1)[0],
			i = p.indexOf('=');
		cookies.set(p.slice(0, i), p.slice(i + 1));
	}
	return r;
}
async function checked(r, label) {
	if (!r.ok) throw Error(`${label} HTTP ${r.status}: ${(await r.text()).slice(0, 300)}`);
	return r.json();
}
await query('INSERT INTO profil (id,cabang_id,username,password,role) VALUES(?,?,?,?,?)', [
	id,
	branch,
	id,
	await bcrypt.hash(password, 10),
	'pemilik'
]);
try {
	const { token: csrf } = await checked(await call('/api/csrf'), 'CSRF');
	await checked(
		await call('/api/veriflogin', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
			body: JSON.stringify({ branch, username: id, password })
		}),
		'Login'
	);
	const { token: authCsrf } = await checked(await call('/api/csrf'), 'CSRF pemilik');
	const post = async (path, method, body) =>
		checked(
			await call(path, {
				method,
				headers: { 'content-type': 'application/json', 'x-csrf-token': authCsrf },
				body: JSON.stringify(body)
			}),
			path
		);
	const root = '/api/pengaturan/stok/reconciliation';
	const job = (await post(root, 'POST', { branch })).data;
	const products = await query(
		'SELECT id,COALESCE(stok,0) AS quantity FROM produk WHERE cabang_id=? AND lacak_stok=1',
		[branch]
	);
	const ingredients = await query(
		'SELECT id,stok_saat_ini AS quantity FROM bahan WHERE cabang_id=? AND COALESCE(is_active,1)=1',
		[branch]
	);
	const quantities = new Map([
		...products.map((x) => ['produk:' + x.id, x.quantity]),
		...ingredients.map((x) => ['bahan:' + x.id, x.quantity])
	]);
	const items = job.items.map((item) => {
		const k = item.entity_type + ':' + item.entity_id;
		assert.ok(quantities.has(k));
		const q =
			item.entity_type === 'produk' && item.entity_id === 'juice' ? 10 : Number(quantities.get(k));
		assert.ok(Number.isFinite(q) && q >= 0);
		return { entity_type: item.entity_type, entity_id: item.entity_id, counted_quantity: q };
	});
	assert.ok(items.some((i) => i.entity_type === 'produk' && i.entity_id === 'juice'));
	for (let i = 0; i < items.length; i += 100)
		await post(`${root}/${job.id}/items`, 'PUT', { branch, items: items.slice(i, i + 100) });
	const result = await post(`${root}/${job.id}/finalize`, 'POST', {
		branch,
		expected_policy_revision: job.expected_policy_revision
	});
	assert.equal(result.data.status, 'applied');
	const [after] = await query('SELECT mode,revision FROM stock_policy WHERE cabang_id=?', [branch]);
	const [stock] = await query('SELECT stok FROM produk WHERE cabang_id=? AND id=?', [
		branch,
		'juice'
	]);
	assert.equal(after.mode, 'tracked');
	assert.equal(stock.stok, 10);
	console.log(
		JSON.stringify({
			branch,
			mode: after.mode,
			revision: after.revision,
			syntheticStock: stock.stok,
			reconciliation: job.id
		})
	);
} finally {
	await query('DELETE FROM auth_sessions WHERE user_id=?', [id]);
	await query('DELETE FROM profil WHERE id=? AND cabang_id=?', [id, branch]);
}
