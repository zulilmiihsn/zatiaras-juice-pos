import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptBranchRelay, createBranchIngress } from '../lib/server/branchIngress';
import { createBranchGateway, LIVE_CONNECTION_PATH } from '../lib/server/branchGateway';
import { readBranchAccountDeployment } from '../lib/server/branchAccountDeployment';
import type { BranchId } from '../lib/server/branchResolver';
import { isBranchStorageKey } from '../lib/server/branchStoragePolicy';
import { withBranchStorage } from '../lib/server/branchStorageEnvironment';
import {
	BRANCH_BACKENDS as backends,
	BRANCH_ROUTE_SECRET as routeSecret,
	BRANCH_SESSION_COOKIE as sessionCookie,
	BRANCH_TEST_ORIGIN as origin,
	branchLoginRequest as loginRequest,
	createBranchIngressFixture as fixture,
	replyNoContent as reply,
	verifyPausedGatewayProbe
} from './helpers/branchIngressFixture';
import {
	verifyBranchStorageClientAdapter,
	verifyBranchStorageGateway,
	verifyBranchStorageWorkerReadOnlyExit,
	verifyBranchStorageWorkerSecurity,
	verifyLiveBranchProbe,
	verifyPausedBranchProbe
} from './helpers/branchStorageRelayChecks';

await test('gateway Pages dan Worker memakai binding privat tanpa fallback untuk backend satu akun', async () => {
	const config = {
		mode: 'gateway',
		paused: false,
		publicOrigin: origin,
		routeSecret,
		backends
	} as const;
	const contacted: string[] = [];
	const env = {
		BRANCH_LOCAL_ORIGIN: backends.get('samarinda')!.origin,
		BRANCH_LOCAL_BACKEND: {
			async fetch(request: Request) {
				contacted.push(`local:${request.headers.get('x-zatiaras-relay-branch')}`);
				return reply();
			}
		}
	};
	const remote = async (request: Request) => {
		contacted.push(`remote:${request.headers.get('x-zatiaras-relay-branch')}`);
		return reply();
	};
	const gateway = createBranchGateway(config, env, async () => reply(), remote);
	assert.equal((await gateway(loginRequest('samarinda'))).status, 204);
	assert.equal((await gateway(loginRequest('berau'))).status, 204);
	const missing = createBranchGateway(
		config,
		{ BRANCH_LOCAL_ORIGIN: env.BRANCH_LOCAL_ORIGIN },
		async () => reply(),
		remote
	);
	assert.equal((await missing(loginRequest('samarinda'))).status, 503);
	const paused = createBranchGateway({ ...config, paused: true }, env, async () => reply(), remote);
	assert.equal((await paused(loginRequest('balikpapan'))).status, 503);
	for (const handle of [gateway, paused]) {
		const probe = await handle(
			new Request(`${origin}${LIVE_CONNECTION_PATH}?branch=berau`, {
				headers: { 'x-zatiaras-relay-key': backends.get('berau')!.secret }
			})
		);
		assert.equal(probe.status, 404);
	}
	assert.deepEqual(contacted, ['local:samarinda', 'remote:berau']);
});

await test('probe Pages hanya meneruskan path baca yang tetap ketika gateway terkunci', async () => {
	await verifyPausedGatewayProbe();
});

test('mode jeda menutup akses ketiga cabang sebelum menyentuh backend', async () => {
	const { handle, called } = fixture(true);
	for (const branch of ['samarinda', 'balikpapan', 'berau']) {
		const response = await handle(loginRequest(branch));
		assert.equal(response.status, 503);
		assert.equal(response.headers.get('cache-control'), 'no-store');
		assert.equal(response.headers.has('set-cookie'), false);
	}
	assert.equal(
		(await handle(new Request(`${origin}/api/pos/kiosk`, { method: 'POST' }))).status,
		503
	);
	assert.equal((await handle(new Request(`${origin}/login`))).status, 503);
	assert.deepEqual(called, []);
});

test('satu origin mengikat rute pada sesi dan mempertahankan cookie, path, serta body', async () => {
	const { handle, called } = fixture();
	assert.equal((await handle(new Request(`${origin}/login`))).status, 204);
	assert.deepEqual(called, []);
	const response = await handle(loginRequest('berau'));
	const cookies = response.headers.getSetCookie();
	assert.equal(cookies.length, 3);
	assert.match(
		cookies[2],
		/^__Host-zatiaras_branch=berau\.[a-f0-9]{64}; Path=\/; HttpOnly; Secure; SameSite=Strict$/
	);
	const cookie = cookies.map((c) => c.split(';')[0]).join('; ');
	const follow = await handle(
		new Request(`${origin}//other.test/api/pos/kiosk?shift=1`, {
			method: 'POST',
			headers: { cookie },
			body: 'form-data'
		})
	);
	assert.deepEqual(await follow.json(), {
		branch: 'berau',
		url: `${origin}//other.test/api/pos/kiosk?shift=1`,
		body: 'form-data'
	});
	assert.equal(
		(
			await handle(
				new Request(`${origin}/api/pos/kiosk`, {
					headers: { cookie: cookie.replace('fixture-berau', 'fixture-samarinda') }
				})
			)
		).status,
		401
	);
	assert.equal(
		(
			await handle(
				new Request(`${origin}/api/pos/kiosk`, {
					headers: { cookie: cookie.replace('branch=berau.', 'branch=balikpapan.') }
				})
			)
		).status,
		401
	);
	assert.deepEqual(called, ['berau', 'berau']);
});

test('gambar publik hanya dirutekan lewat key bercabang; jalur arsip dan tulis tetap butuh sesi', async () => {
	const { handle, called } = fixture();
	const image = (key: string, init?: RequestInit) =>
		handle(
			new Request(`${origin}/api/upload?${new URLSearchParams({ key, branch: 'samarinda' })}`, init)
		);
	const valid = await image('produk/berau/1234.webp', {
		headers: { cookie: 'fixture', authorization: 'fixture' }
	});
	assert.equal(valid.status, 200);
	const data = await valid.json();
	assert.equal(data.branch, 'berau');
	assert.deepEqual([...new URL(data.url).searchParams], [['key', 'produk/berau/1234.webp']]);
	for (const key of [
		'arsip/berau/data.json',
		'produk/1234.webp',
		'produk/berau/../abcd.webp',
		'produk/unknown/1234.webp'
	])
		assert.equal((await image(key)).status, 404);
	assert.equal((await image('produk/berau/1234.webp', { method: 'POST' })).status, 401);
	assert.equal((await handle(new Request(`${origin}/api/archive/download`))).status, 401);
	assert.deepEqual(called, ['berau']);
});

test('menu publik dirutekan ke cabang outlet tanpa sesi; method lain dan outlet asing tetap tertutup', async () => {
	const { handle, called } = fixture();
	const outlets: Array<[string, BranchId]> = [
		['juanda', 'samarinda'],
		['merah-delima', 'berau'],
		['kutilang', 'balikpapan']
	];
	for (const [outlet, branch] of outlets) {
		const response = await handle(
			new Request(`${origin}/api/public/menu?outlet=${outlet}&extra=1`, {
				headers: { cookie: 'fixture', authorization: 'Bearer fixture-menu' }
			})
		);
		assert.equal(response.status, 200);
		const data = await response.json();
		assert.equal(data.branch, branch);
		assert.deepEqual([...new URL(data.url).searchParams], [['outlet', outlet]]);
	}
	assert.equal((await handle(new Request(`${origin}/api/public/menu?outlet=asing`))).status, 404);
	assert.equal(
		(
			await handle(
				new Request(`${origin}/api/public/menu?outlet=juanda`, {
					method: 'POST',
					headers: { authorization: 'Bearer fixture-menu' }
				})
			)
		).status,
		401
	);
	assert.deepEqual(
		called,
		outlets.map(([, branch]) => branch)
	);
});

test('cek stok mengikuti outlet dan tidak meneruskan sesi kasir', async () => {
	const { handle } = fixture();
	// Jam ramai: 100 pesanan terbuka dengan 20 baris tidak boleh ditolak karena ukurannya.
	const held = Array(100).fill(
		Array(20).fill({ productId: crypto.randomUUID(), qty: 1, addOnIds: [] })
	);
	assert.ok(JSON.stringify(held).length > 128 * 1024);
	for (const [outlet, branch] of [
		['juanda', 'samarinda'],
		['merah-delima', 'berau'],
		['kutilang', 'balikpapan']
	]) {
		const res = await handle(
			new Request(`${origin}/api/public/web-orders/stock?outlet=${outlet}`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					authorization: 'Bearer fixture-stock',
					cookie: 'fixture'
				},
				body: JSON.stringify({ items: [{ productId: 'p', qty: 2 }], held })
			})
		);
		assert.equal(res.status, 200);
		assert.equal((await res.json()).branch, branch);
	}
});

test('notifikasi web hanya menuju cabang dari satu outlet dan tanpa sesi atau isi', async () => {
	const { handle, called } = fixture();
	const notify = (query: string, method = 'POST', body?: string, proof?: string) =>
		handle(
			new Request(`${origin}/api/public/web-orders/notify?${query}`, {
				method,
				body,
				headers: {
					authorization: 'Bearer fixture-notify',
					cookie: 'fixture',
					origin,
					...(proof ? { 'x-zpos-web-intake-proof': proof } : {})
				}
			})
		);
	for (const [outlet, branch] of [
		['juanda', 'samarinda'],
		['merah-delima', 'berau'],
		['kutilang', 'balikpapan']
	]) {
		const response = await notify('outlet=' + outlet);
		assert.equal(response.status, 200);
		const data = await response.json();
		assert.equal(data.branch, branch);
		assert.equal(data.body, '');
		assert.equal(data.intakeProof, undefined);
	}
	const withProof = await notify('outlet=juanda', 'POST', '', 'v1.ZT-AAA222.1.' + 'a'.repeat(64));
	assert.equal(withProof.status, 200);
	assert.equal((await withProof.json()).intakeProof, 'v1.ZT-AAA222.1.' + 'a'.repeat(64));
	assert.equal((await notify('outlet=asing')).status, 404);
	assert.equal((await notify('outlet=juanda&outlet=kutilang')).status, 400);
	assert.equal((await notify('outlet=juanda&branch=berau')).status, 400);
	assert.equal((await notify('outlet=juanda', 'POST', '{}')).status, 400);
	assert.equal((await notify('outlet=juanda', 'GET')).status, 401);
	assert.deepEqual(called, ['samarinda', 'berau', 'balikpapan', 'samarinda']);
});

test('penyimpanan bersama hanya menerima key gambar dan arsip milik cabang', () => {
	for (const branch of ['samarinda', 'balikpapan', 'berau'] as const) {
		assert.equal(isBranchStorageKey(branch, `produk/${branch}/1234-abcd.webp`), true);
		assert.equal(
			isBranchStorageKey(branch, `arsip/${branch}/2025/arsip-${branch}-sebelum-2025-1234abcd.json`),
			true
		);
		for (const key of [
			'produk/1234.webp',
			`produk/${branch}/../abcd.webp`,
			`arsip/${branch}/2025/../../secret.json`,
			`arsip/${branch}/2025/data.txt`,
			`arsip/${branch}/2025/arsip-berau-sebelum-2025.json`,
			`private/${branch}/x`,
			'produk/unknown/1234.webp',
			'produk/berau/1234.webp?x'
		])
			assert.equal(isBranchStorageKey(branch, key), false, key);
	}
	assert.equal(isBranchStorageKey('samarinda', 'produk/berau/1234.webp'), false);
});

test('relay R2 membatasi identitas, cabang, operasi, ukuran dan kegagalan bucket', async () => {
	await verifyBranchStorageGateway();
});

test('adapter R2 meneruskan metadata dan readback serta gagal tertutup saat relay gagal', async () => {
	await verifyBranchStorageClientAdapter();
});

test('worker R2 menolak konfigurasi hilang dan identitas palsu', async () => {
	await verifyBranchStorageWorkerSecurity();
});

await test('worker R2 harus secara eksplisit keluar dari mode read-only produksi', async () => {
	await verifyBranchStorageWorkerReadOnlyExit();
});

await test('probe tertutup hanya membaca D1 cabang dan R2; shift aktif atau relay gagal menolak kesiapan', async () => {
	await verifyPausedBranchProbe();
});

await test('probe rilis live memerlukan fence cabang dan status koordinator aktif tanpa mengosongkan antrean', async () => {
	await verifyLiveBranchProbe();
});

test('adapter hanya aktif pada backend dengan konfigurasi lengkap dan tidak menimpa bucket lokal', () => {
	const original = { OTHER: 1 };
	assert.equal(withBranchStorage(original, 'berau'), original);
	assert.throws(() =>
		withBranchStorage({ BRANCH_STORAGE_ORIGIN: 'https://storage.test' }, 'berau')
	);
	assert.throws(() =>
		withBranchStorage(
			{
				BRANCH_STORAGE_ORIGIN: 'https://storage.test',
				BRANCH_STORAGE_SECRET: 's'.repeat(32),
				STORAGE: {}
			},
			'berau'
		)
	);
	const result = withBranchStorage(
		{
			BRANCH_STORAGE_ORIGIN: 'https://storage.test',
			BRANCH_STORAGE_SECRET: 's'.repeat(32),
			BRANCH_STORAGE_LOCAL: { fetch: async () => new Response(null, { status: 404 }) }
		},
		'berau'
	);
	assert.ok(result.STORAGE);
});

test('rute yang gagal tidak diteruskan ke cabang lain dan tidak membuat cookie', async () => {
	const { handle, called, outages } = fixture();
	outages.add('samarinda');
	assert.equal((await handle(loginRequest('unknown'))).status, 400);
	const tooLarge = await handle(
		new Request(`${origin}/api/veriflogin`, { method: 'POST', body: 'x'.repeat(8193) })
	);
	assert.equal(tooLarge.status, 413);
	const failure = await handle(loginRequest('samarinda'));
	assert.equal(failure.status, 503);
	assert.equal(failure.headers.has('set-cookie'), false);
	assert.equal((await handle(loginRequest('balikpapan'))).status, 200);
	assert.deepEqual(called, ['samarinda', 'balikpapan']);
});

test('konfigurasi gagal tertutup bila gateway atau backend membawa binding cabang lain', () => {
	const common = { BRANCH_PUBLIC_ORIGIN: origin };
	const gateway = { ...common, BRANCH_ACCOUNT_MODE: 'gateway', BRANCH_ROUTE_SECRET: routeSecret };
	const gatewayWithRoutes = Object.assign(
		gateway,
		Object.fromEntries(
			[...backends].flatMap(([branch, backend]) => [
				[`BRANCH_ORIGIN_${branch.toUpperCase()}`, backend.origin],
				[`BRANCH_RELAY_${branch.toUpperCase()}`, backend.secret]
			])
		)
	);
	assert.equal(readBranchAccountDeployment(gatewayWithRoutes).mode, 'gateway');
	const paused = readBranchAccountDeployment({
		...gatewayWithRoutes,
		BRANCH_CUTOVER_STATE: 'paused'
	});
	assert.equal(paused.mode === 'gateway' && paused.paused, true);
	assert.throws(
		() =>
			readBranchAccountDeployment({
				...gatewayWithRoutes,
				BRANCH_PRODUCTION_CANDIDATE: 'yes',
				BRANCH_CUTOVER_STATE: 'open'
			}),
		/Kandidat produksi wajib tetap dijeda/
	);
	assert.throws(
		() => readBranchAccountDeployment({ ...gatewayWithRoutes, BRANCH_CUTOVER_STATE: 'unexpected' }),
		/Status peralihan/
	);
	assert.throws(
		() => readBranchAccountDeployment({ ...gatewayWithRoutes, DB_SAMARINDA_GROUP: {} }),
		/gateway tidak boleh/i
	);
	const backend = {
		...common,
		BRANCH_ACCOUNT_MODE: 'backend',
		BRANCH_ACCOUNT_IDENTITY: 'berau',
		BRANCH_RELAY_SECRET: 'b'.repeat(32),
		REALTIME_HUB: {},
		DB_BERAU_GROUP: {}
	};
	assert.equal(readBranchAccountDeployment(backend).mode, 'backend');
	assert.throws(
		() => readBranchAccountDeployment({ ...backend, DB_SAMARINDA_GROUP: {} }),
		/koordinator cabangnya sendiri/i
	);
	assert.throws(
		() => readBranchAccountDeployment({ ...backend, BRANCH_ACCOUNT_IDENTITY: 'samarinda' }),
		/koordinator cabangnya sendiri/i
	);
});

test('backend menolak akses langsung dan identitas cabang yang tidak cocok', () => {
	const backend = backends.get('berau')!;
	const opt = { branch: 'berau', secret: backend.secret, publicOrigin: origin } as const;
	assert.equal(acceptBranchRelay(new Request(backend.origin), opt), null);
	assert.equal(
		acceptBranchRelay(
			new Request(backend.origin, {
				headers: { 'x-zatiaras-relay-key': backend.secret, 'x-zatiaras-relay-branch': 'samarinda' }
			}),
			opt
		),
		null
	);
	assert.throws(
		() =>
			createBranchIngress({
				origin,
				backends: new Map([['berau', { origin, secret: backend.secret }]]),
				routeSecret,
				sessionCookie,
				servePublic: async () => reply()
			}),
		/tidak terisolasi/
	);
});
