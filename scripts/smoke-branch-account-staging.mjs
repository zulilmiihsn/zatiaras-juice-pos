import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import bcrypt from 'bcryptjs';
import { buildBranchStagingConfigs } from './branch-account-staging-config.mjs';

if (
	process.env.GITHUB_ACTIONS !== 'true' ||
	process.env.GITHUB_REF !== 'refs/heads/main' ||
	!process.env.RUNNER_TEMP
)
	throw new Error('Smoke hanya boleh dijalankan oleh workflow staging lintas akun');

const marker = join(process.env.RUNNER_TEMP, 'zpos-restore-berau');
const configs = buildBranchStagingConfigs({
	...JSON.parse(process.env.BRANCH_STAGING_INVENTORY ?? '{}'),
	main: 'unused',
	storageMain: 'unused',
	publicAssets: 'unused'
});
const { samarinda, berau } = configs.backends;
const [db] = samarinda.d1_databases;
assert.equal(samarinda.name, 'zpos-samarinda-staging');
assert.equal(berau.name, 'zpos-berau-staging');
assert.equal(configs.gateway.name, 'zpos-gateway-staging');
assert.ok(!(await readFile('wrangler.pages.jsonc', 'utf8')).includes(db.database_id));
const gateway = configs.gateway.vars.BRANCH_PUBLIC_ORIGIN;

async function cloudflare(branch, path, body) {
	const token = process.env[`BRANCH_CF_TOKEN_${branch.toUpperCase()}`];
	assert.ok(token, `Token ${branch} tidak tersedia`);
	const account = configs.backends[branch].account_id;
	const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/${path}`, {
		method: body ? 'POST' : 'GET',
		headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
		body: body && JSON.stringify(body),
		signal: AbortSignal.timeout(12_000)
	});
	const data = await response.json();
	if (!response.ok || !data.success)
		throw new Error(
			`${branch}: Cloudflare HTTP ${response.status}; kode ${data.errors?.map((e) => e.code).join(',') ?? '-'}`
		);
	return data.result;
}

async function query(sql, params = [], branch = 'samarinda') {
	const [database] = configs.backends[branch].d1_databases;
	const [result] = await cloudflare(branch, `d1/database/${database.database_id}/query`, {
		sql,
		params
	});
	assert.equal(result.success, true, 'Query smoke gagal');
	return result.results;
}

const subdomainPath = `workers/scripts/${berau.name}/subdomain`;
const getBerau = () => cloudflare('berau', subdomainPath);
const setBerau = (enabled) =>
	cloudflare('berau', subdomainPath, { enabled, previews_enabled: false });

function browser(origin = gateway, key) {
	const cookies = new Map();
	return async (path, init = {}) => {
		const headers = new Headers(init.headers);
		if (init.method) headers.set('origin', origin);
		if (key) headers.set('x-zpos-pages-smoke', key);
		headers.set('cookie', [...cookies].map(([key, value]) => `${key}=${value}`).join('; '));
		const response = await fetch(origin + path, {
			...init,
			headers,
			redirect: 'manual',
			signal: AbortSignal.timeout(12_000)
		});
		for (const header of response.headers.getSetCookie()) {
			const pair = header.split(';', 1)[0];
			const i = pair.indexOf('=');
			cookies.set(pair.slice(0, i), pair.slice(i + 1));
		}
		return response;
	};
}
async function login(call, branch, username, password) {
	const csrf = await call('/api/csrf');
	assert.equal(csrf.status, 200);
	const { token } = await csrf.json();
	return call('/api/veriflogin', {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'x-csrf-token': token },
		body: JSON.stringify({ branch, username, password })
	});
}
async function probeBerau() {
	const response = await login(browser(), 'berau', `smoke-${randomUUID()}`, 'invalid');
	const result = await response.text();
	return {
		status: response.status,
		healthy: response.status === 401 && result.includes('INVALID_CREDENTIALS')
	};
}
async function restoreBerau() {
	try {
		await readFile(marker);
	} catch (error) {
		if (error.code === 'ENOENT') return;
		throw error;
	}
	await setBerau(true);
	for (let n = 0; n < 3; n++) {
		await sleep(4000);
		if ((await getBerau()).enabled === true && (await probeBerau()).healthy) {
			await rm(marker);
			console.log('Berau staging aktif dan autentikasi merespons kembali');
			return;
		}
	}
	throw new Error('Pemulihan Berau belum terverifikasi');
}

async function smoke({ pagesOrigin, pagesKey } = {}) {
	if (pagesOrigin) {
		assert.match(pagesOrigin, /^https:\/\/zpos-pages-drill-\d{1,16}-\d{1,4}\.pages\.dev$/);
		assert.match(pagesKey, /^[a-f0-9]{64}$/);
		for (const branch of ['samarinda', 'balikpapan', 'berau']) {
			const response = await login(
				browser(pagesOrigin, pagesKey),
				branch,
				`smoke-${randomUUID()}`,
				'invalid'
			);
			assert.equal(response.status, 401, `${branch}: login uji Pages tidak mencapai backend`);
			assert.equal((await response.json()).code, 'INVALID_CREDENTIALS');
		}
	}
	for (const branch of pagesOrigin ? ['samarinda'] : ['samarinda', 'balikpapan', 'berau']) {
		const [database] = configs.backends[branch].d1_databases;
		assert.equal(configs.backends[branch].name, `zpos-${branch}-staging`);
		assert.ok(!(await readFile('wrangler.pages.jsonc', 'utf8')).includes(database.database_id));
		const identity = await cloudflare(branch, `d1/database/${database.database_id}`);
		assert.equal(identity.name, `zpos-${branch}-staging`);
		assert.equal(identity.uuid, database.database_id);
		const branchQuery = (sql, params = []) => query(sql, params, branch);
		assert.equal(
			(
				await branchQuery('SELECT COUNT(*) AS n FROM sesi_toko WHERE cabang_id=? AND is_active=1', [
					branch
				])
			)[0].n,
			0
		);
		const [policy = { mode: 'tracked' }] = await branchQuery(
			'SELECT mode FROM stock_policy WHERE cabang_id=?',
			[branch]
		);
		assert.ok(
			policy && ['ignored', 'tracked'].includes(policy.mode),
			`${branch}: kebijakan stok tidak tersedia`
		);
		const [product] = await branchQuery(
			"SELECT id,harga,stok FROM produk WHERE cabang_id=? AND is_active=1 AND harga>0 AND (?='ignored' OR (lacak_stok=1 AND stok>0 AND COALESCE(lacak_bahan,0)=0)) ORDER BY id LIMIT 1",
			[branch, policy.mode]
		);
		assert.ok(
			product,
			`${branch}: produk staging untuk kebijakan stok ${policy.mode} tidak tersedia`
		);
		const id = `smoke-${randomUUID()}`;
		const password = randomBytes(24).toString('hex');
		await branchQuery(
			'INSERT INTO profil (id,cabang_id,username,password,role) VALUES(?,?,?,?,?)',
			[id, branch, id, await bcrypt.hash(password, 10), 'kasir']
		);
		const call = browser(pagesOrigin, pagesKey);
		const session = await login(call, branch, id, password);
		assert.equal(session.status, 200, `Login ${branch} gagal`);
		const loginPayload = await session.json();
		assert.equal(loginPayload.cashierPos, true);
		assert.equal(loginPayload.user.role, 'kasir');
		const api = '/api/pos/kiosk';
		const { userId } = await (await call(api)).json();
		assert.equal(userId, id);
		const { token } = await (await call('/api/csrf')).json();
		const scope = { expectedBranch: branch, expectedUserId: userId };
		const action = async (method, body) => {
			const result = await call(api, {
				method,
				headers: { 'content-type': 'application/json', 'x-csrf-token': token },
				body: JSON.stringify({ ...scope, ...body })
			});
			assert.equal(result.status, 200, `Aksi ${method} gagal`);
			return result.json();
		};
		const transact = async () => {
			await action('PATCH', { action: 'open', id, openingCash: 100000 });
			try {
				const sale = {
					id: `${id}-sale`,
					shiftId: id,
					payment: 'tunai',
					cash: product.harga,
					lines: [
						{
							productId: product.id,
							qty: 1,
							unitPrice: product.harga,
							portion: 'reguler',
							addOnIds: []
						}
					]
				};
				const recorded = await action('POST', { sale });
				assert.equal(recorded.receiptId, sale.id);
				assert.deepEqual(await action('POST', { sale }), recorded);
			} finally {
				await action('PATCH', { action: 'close', id, confirm: true });
			}
		};
		if (pagesOrigin || branch !== 'samarinda') await transact();
		else {
			const original = await getBerau();
			assert.equal(original.enabled, true);
			assert.equal(original.previews_enabled, false);
			assert.equal((await probeBerau()).healthy, true);
			await writeFile(marker, '', { flag: 'wx', mode: 0o600 });
			try {
				await setBerau(false);
				await sleep(5000);
				const down = await probeBerau();
				assert.ok([404, 502, 503].includes(down.status), 'Gangguan Berau belum terkonfirmasi');
				console.log(`Akses Berau staging gagal sebagaimana disimulasikan (HTTP ${down.status})`);
				await transact();
				assert.ok(
					[404, 502, 503].includes((await probeBerau()).status),
					'Gangguan tidak bertahan selama transaksi'
				);
			} finally {
				await restoreBerau();
			}
		}
		const deadline = Date.now() + 45_000;
		let closed;
		do {
			await sleep(3000);
			[closed] = await branchQuery('SELECT is_active FROM sesi_toko WHERE cabang_id=? AND id=?', [
				branch,
				id
			]);
		} while (closed?.is_active !== 0 && Date.now() < deadline);
		assert.equal(closed?.is_active, 0);
		const [ledger] = await branchQuery(
			'SELECT COUNT(*) AS n,SUM(nominal) AS total FROM buku_kas WHERE cabang_id=? AND id_sesi_toko=?',
			[branch, id]
		);
		assert.deepEqual(ledger, { n: 1, total: product.harga });
		const [inventory] = await branchQuery('SELECT stok FROM produk WHERE cabang_id=? AND id=?', [
			branch,
			product.id
		]);
		assert.equal(inventory.stok, policy.mode === 'tracked' ? product.stok - 1 : product.stok);
		console.log(
			`${branch}: penjualan, struk, retry tanpa duplikasi, tutup shift, dan kebijakan stok ${policy.mode} terverifikasi`
		);
	}
}

export function smokeFromPages(pagesOrigin, pagesKey) {
	return smoke({ pagesOrigin, pagesKey });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (process.argv.includes('--restore')) await restoreBerau();
	else await smoke();
}
