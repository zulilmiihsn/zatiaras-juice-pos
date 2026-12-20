// Owned Workerd resources only: a compiled gateway and three fully isolated application workers.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import bcrypt from 'bcryptjs';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { snapshotBuiltAssets, verifyBuiltSnapshot } from './test-fixtures/compiled-browser.mjs';
import {
	immutableAssetHash,
	immutablePageAssets,
	mergeVerifiedImmutableAssets
} from './pages-release-assets.mjs';
import { wranglerInvocation } from './wrangler-cli.mjs';
import {
	assertDrillParity,
	captureDrillParity,
	copyToD1,
	drillIdentifier
} from './restore-drill-local.mjs';

const branches = ['samarinda', 'balikpapan', 'berau'];
const publicOrigin = 'https://zatiaraspos-staging.pages.dev';
const stagingAlias = 'https://zpos-gateway-staging.branch.test';
const backendOrigin = (branch) => `https://${branch}.branch.test`;
const storageOrigin = 'https://storage.branch.test';
const secret = () => randomBytes(32).toString('hex');
const maintenanceSecret = secret();
const storageKeys = Object.fromEntries(branches.map((branch) => [branch, secret()]));
const relayKeys = Object.fromEntries(branches.map((branch) => [branch, secret()]));
const dbBinding = (branch) => `DB_${branch.toUpperCase()}_GROUP`;
const fixtures = await mkdtemp(join(tmpdir(), 'zpos-branch-compiled-'));
let runtime;
let previousBuildCopy;
let unavailableBackend = backendOrigin('berau');
let corruptArchiveReadback = false;
function sendToStorage(request) {
	const url = new URL(request.url);
	if (url.origin !== storageOrigin) return new Response(null, { status: 502 });
	if (
		corruptArchiveReadback &&
		request.method === 'GET' &&
		url.searchParams.get('key')?.startsWith('arsip/')
	)
		return new Response('{}', { headers: { 'content-type': 'application/json' } });
	return runtime.dispatchFetch(request);
}

async function buildWorker(entry, source = resolve('staging', entry), variant = '') {
	const name = `owned-${entry.split('.')[0]}${variant}`;
	const config = join(fixtures, `${name}.json`);
	const out = join(fixtures, name);
	await writeFile(
		config,
		JSON.stringify({
			name,
			main: source,
			compatibility_date: '2026-06-29',
			compatibility_flags: ['nodejs_compat']
		}),
		{ flag: 'wx' }
	);
	const run = wranglerInvocation(['deploy', '--dry-run', '--config', config, '--outdir', out]);
	const result = spawnSync(run.command, run.args, {
		...run.options,
		env: { ...process.env, WRANGLER_WRITE_LOGS: 'false', WRANGLER_SEND_METRICS: 'false' },
		timeout: 75_000
	});
	if (result.error) throw result.error;
	assert.equal(result.status, 0, result.stderr || result.stdout);
	return join(out, `${entry.split('.')[0]}.js`);
}

async function prepareRollingFixture(candidateAssets) {
	const previous = process.env.ZPOS_ROLLING_PREVIOUS_ARTIFACT;
	if (!previous) return null;
	const expectedSha = process.env.ZPOS_ROLLING_PREVIOUS_SHA;
	assert.match(expectedSha ?? '', /^[a-f0-9]{40}$/);
	const root = resolve(previous);
	const manifest = JSON.parse(await readFile(join(root, 'build-artifacts.json'), 'utf8'));
	assert.equal(manifest.schema, 2);
	assert.equal(manifest.commit_sha, expectedSha);
	assert.equal(manifest.artifact_root, '.svelte-kit/cloudflare');
	const roots = {
		[manifest.artifact_root]: manifest.files,
		'.svelte-kit/cloudflare-tmp': manifest.runtime_files['.svelte-kit/cloudflare-tmp'],
		'.svelte-kit/output/server': manifest.runtime_files['.svelte-kit/output/server']
	};
	// Older server modules need to resolve the fixture checkout's installed dependencies.
	previousBuildCopy = await mkdtemp(resolve('.svelte-kit', 'rolling-fixture-'));
	for (const [path, hashes] of Object.entries(roots)) {
		await verifyBuiltSnapshot(join(root, path), hashes);
		const copy = join(previousBuildCopy, path);
		await cp(join(root, path), copy, { recursive: true, force: false, errorOnExist: true });
		await verifyBuiltSnapshot(copy, hashes);
	}
	const app = join(previousBuildCopy, manifest.artifact_root);
	const previousAssets = join(fixtures, 'previous-assets');
	await snapshotBuiltAssets(app, previousAssets);
	const retained = await mergeVerifiedImmutableAssets(app, candidateAssets, manifest.files);

	// Reuse the fixture's real branch adapter around the previous CI-built app, but never point it at remote bindings.
	const entry = 'branch-account-worker.mjs';
	const wrapper = (await readFile(resolve('staging', entry), 'utf8'))
		.replaceAll('../.svelte-kit/cloudflare/', `${app.replaceAll('\\', '/')}/`)
		.replaceAll('../src/', `${resolve('src').replaceAll('\\', '/')}/`);
	const oldSource = join(fixtures, entry);
	await writeFile(oldSource, wrapper, { flag: 'wx' });
	return {
		script: await buildWorker(entry, oldSource, '-previous'),
		assets: previousAssets,
		retained
	};
}

function d1Adapter(db) {
	return { all: async (sql) => (await db.prepare(sql).all()).results };
}

/** Mirrors the staging export/replay assertions on synthetic, local D1 only. */
async function restoreOwnedSnapshot(source, target) {
	const adapter = d1Adapter(source);
	const before = await captureDrillParity(adapter);
	const snapshot = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
	try {
		const objects = await adapter.all(
			"SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY type,name"
		);
		for (const type of ['table', 'index'])
			for (const object of objects.filter((o) => o.type === type)) snapshot.exec(object.sql);
		for (const table of Object.keys(before)) {
			const identifier = drillIdentifier(table);
			const columns = snapshot
				.prepare(`PRAGMA table_info(${identifier})`)
				.all()
				.map((c) => c.name);
			const insert = snapshot.prepare(
				`INSERT INTO ${identifier} (${columns.map(drillIdentifier).join(',')}) VALUES (${columns.map(() => '?').join(',')})`
			);
			for (const row of await adapter.all(`SELECT * FROM ${identifier}`))
				insert.run(...columns.map((column) => row[column]));
		}
		for (const object of objects.filter((o) => o.type === 'trigger')) snapshot.exec(object.sql);
		assert.equal(snapshot.prepare('PRAGMA foreign_key_check').all().length, 0);
		await copyToD1(snapshot, target);
		assertDrillParity(before, await captureDrillParity(d1Adapter(target)));
	} finally {
		snapshot.close();
	}
}

async function seed(branch, passwordHash, migrations, worker = branch, activate = true) {
	const db = await runtime.getD1Database(dbBinding(branch), worker);
	const source =
		branch === 'balikpapan'
			? await runtime.getD1Database('LEGACY_FIXTURE', 'cutover-fixtures')
			: db;
	for (const schema of migrations) await source.batch(schema.map((sql) => source.prepare(sql)));
	await source
		.prepare(
			"INSERT INTO profil (id,cabang_id,username,password,role) VALUES(?,?,'kasir',?,'kasir')"
		)
		.bind(`${branch}-cashier`, branch, passwordHash)
		.run();
	await source
		.prepare(
			"INSERT INTO produk (id,cabang_id,nama,harga,stok,lacak_stok,lacak_bahan,is_active) VALUES('juice',?,'Jus Uji',10000,5,1,0,1)"
		)
		.bind(branch)
		.run();
	await source
		.prepare(
			"INSERT INTO profil (id,cabang_id,username,password,role) VALUES(?,?,'pemilik',?,'pemilik')"
		)
		.bind(`${branch}-owner`, branch, passwordHash)
		.run();
	if (branch === 'balikpapan') {
		await source.batch([
			source
				.prepare(
					`INSERT INTO bahan (id,cabang_id,nama,satuan,stok_saat_ini,is_active)
				VALUES ('fixture-syrup',?,'Sirup Uji','gram',0,1)`
				)
				.bind(branch),
			source
				.prepare(
					`INSERT INTO produk (id,cabang_id,nama,harga,stok,lacak_stok,lacak_bahan,is_active)
				VALUES ('syrup-menu',?,'Minuman Sirup Uji',15000,0,0,1,1)`
				)
				.bind(branch),
			source
				.prepare(
					`INSERT INTO resep_produk (id,cabang_id,produk_id,bahan_id,jumlah_per_item)
				VALUES ('syrup-recipe',?,'syrup-menu','fixture-syrup',50)`
				)
				.bind(branch)
		]);
	}
	if (branch === 'berau' && worker === branch) {
		const salt = Buffer.alloc(16);
		const digest = pbkdf2Sync('9876', salt, 10_000, 32, 'sha256');
		await source
			.prepare('INSERT INTO pengaturan (id, cabang_id, pin_hash) VALUES (?, ?, ?)')
			.bind(
				'fixture-pin',
				branch,
				`pbkdf2-sha256$10000$${salt.toString('hex')}$${digest.toString('hex')}`
			)
			.run();
	}
	if (source !== db) {
		await source.prepare('INSERT INTO kiosk_shift_cutover(cabang_id) VALUES(?)').bind(branch).run();
		await restoreOwnedSnapshot(source, db);
	}
	if (!activate) return { db, source };
	const namespace = await runtime.getDurableObjectNamespace('REALTIME_HUB', worker);
	const hub = namespace.get(namespace.idFromName(`cashier:${branch}`));
	const project = (action) =>
		hub.fetch(`https://cashier.internal/projection/${action}`, {
			method: 'POST',
			body: JSON.stringify({ branch })
		});
	const activation = await project('activate-production');
	assert.equal(activation.status, 200, `${branch}: aktivasi fixture`);
	assert.deepEqual(await activation.json(), { ok: true, status: 'initialized' });
	return { db, source };
}

function browserCaller() {
	const cookies = new Map();
	return {
		cookies,
		async fetch(path, init = {}) {
			const headers = new Headers(init.headers);
			headers.set('cookie', [...cookies].map(([key, value]) => `${key}=${value}`).join('; '));
			headers.set('cf-connecting-ip', '192.0.2.5');
			if (init.method === 'POST') headers.set('origin', publicOrigin);
			const response = await runtime.dispatchFetch(publicOrigin + path, {
				...init,
				headers,
				redirect: 'manual'
			});
			for (const value of response.headers.getSetCookie()) {
				const pair = value.split(';', 1)[0];
				const equals = pair.indexOf('=');
				cookies.set(pair.slice(0, equals), pair.slice(equals + 1));
			}
			return response;
		}
	};
}

try {
	const scriptPath = await buildWorker('branch-account-worker.mjs');
	const pagesScript = await buildWorker('branch-account-pages.mjs');
	const storageScript = await buildWorker('branch-storage-worker.ts');
	const assetDirectory = join(fixtures, 'assets');
	await snapshotBuiltAssets(resolve('.svelte-kit/cloudflare'), assetDirectory);
	const rolling = await prepareRollingFixture(assetDirectory);
	const common = {
		modules: true,
		compatibilityDate: '2026-06-29',
		compatibilityFlags: ['nodejs_compat'],
		scriptPath,
		// Workerd resolves bundled module names relative to this root, not the repo cwd.
		modulesRoot: fixtures,
		assets: { directory: assetDirectory, binding: 'ASSETS', run_worker_first: true }
	};
	const shared = { BRANCH_PUBLIC_ORIGIN: publicOrigin };
	const pagesOrigin = (state) => `https://pages-${state}.example.test`;
	const pagesFixtures = ['paused', 'open'].map((state) => ({
		...common,
		scriptPath: pagesScript,
		name: `pages-${state}`,
		routes: [`${pagesOrigin(state)}/*`],
		bindings: {
			BRANCH_PUBLIC_ORIGIN: pagesOrigin(state),
			BRANCH_ACCOUNT_MODE: 'gateway',
			BRANCH_PRODUCTION_CANDIDATE: state === 'paused' ? 'yes' : 'no',
			BRANCH_CUTOVER_STATE: state,
			BRANCH_ROUTE_SECRET: secret(),
			...Object.fromEntries(
				branches.flatMap((branch) => [
					[`BRANCH_ORIGIN_${branch.toUpperCase()}`, backendOrigin(branch)],
					[`BRANCH_RELAY_${branch.toUpperCase()}`, relayKeys[branch]]
				])
			)
		}
	}));
	const readyOrigin = 'https://berau-ready.example.test';
	const backend = (branch, name = branch, origin = backendOrigin(branch)) => ({
		...common,
		name,
		routes: [origin + '/*'],
		d1Databases: { [dbBinding(branch)]: randomUUID() },
		...(branch === 'samarinda'
			? { serviceBindings: { BRANCH_STORAGE_LOCAL: sendToStorage } }
			: { outboundService: sendToStorage }),
		durableObjects: {
			REALTIME_HUB: { className: 'RealtimeDurableObject', useSQLite: true },
			BRANCH_MAINTENANCE: { className: 'BranchMaintenanceAlarm', useSQLite: true }
		},
		bindings: {
			...shared,
			BRANCH_ACCOUNT_MODE: 'backend',
			BRANCH_ACCOUNT_IDENTITY: branch,
			BRANCH_CONNECTION_PROBE: 'yes',
			BRANCH_OPERATIONAL_READY: 'yes',
			BRANCH_MAINTENANCE_SECRET: maintenanceSecret,
			BRANCH_STORAGE_ORIGIN: storageOrigin,
			BRANCH_STORAGE_SECRET: storageKeys[branch],
			BRANCH_RELAY_SECRET: relayKeys[branch],
			KIOSK_PROJECTION_BRANCHES: branch,
			POS_PRICE_SIGNING_KEY: secret()
		}
	});
	const readyBackend = backend('berau', 'berau-ready', readyOrigin);
	const activationSecret = secret();
	Object.assign(readyBackend.bindings, {
		BRANCH_ACTIVATION_SECRET: activationSecret,
		BRANCH_PRODUCTION_CANDIDATE: 'yes',
		BRANCH_CUTOVER_STATE: 'paused',
		BRANCH_CONNECTION_PROBE: 'yes',
		BRANCH_OPERATIONAL_READY: 'yes'
	});
	const runtimeOptions = {
		...(rolling && {
			resourcePersistencePath: join(fixtures, 'persistent'),
			isolatedResourcePersistencePath: join(fixtures, 'isolated')
		}),
		workers: [
			{
				...common,
				name: 'gateway',
				routes: [stagingAlias + '/*'],
				serviceBindings: {
					BRANCH_LOCAL_BACKEND: async (request) => {
						if (new URL(request.url).origin !== backendOrigin('samarinda'))
							return new Response(null, { status: 502 });
						return runtime.dispatchFetch(request);
					}
				},
				outboundService: async (request) => {
					if (new URL(request.url).origin === unavailableBackend)
						return new Response('Backend is down', { status: 503 });
					if (
						!branches
							.slice(1)
							.some((branch) => backendOrigin(branch) === new URL(request.url).origin)
					)
						return new Response(null, { status: 502 });
					return runtime.dispatchFetch(request);
				},
				bindings: {
					...shared,
					BRANCH_ACCOUNT_MODE: 'gateway',
					BRANCH_STAGING_ALIAS_ORIGIN: stagingAlias,
					BRANCH_LOCAL_ORIGIN: backendOrigin('samarinda'),
					BRANCH_ROUTE_SECRET: secret(),
					...Object.fromEntries(
						branches.flatMap((branch) => [
							[`BRANCH_ORIGIN_${branch.toUpperCase()}`, backendOrigin(branch)],
							[`BRANCH_RELAY_${branch.toUpperCase()}`, relayKeys[branch]]
						])
					)
				}
			},
			{
				modules: true,
				compatibilityDate: common.compatibilityDate,
				compatibilityFlags: common.compatibilityFlags,
				scriptPath: storageScript,
				modulesRoot: fixtures,
				name: 'storage',
				routes: [storageOrigin + '/*'],
				r2Buckets: { STORAGE: 'assets-shared' },
				bindings: Object.fromEntries(
					branches.map((branch) => [`STORAGE_SECRET_${branch.toUpperCase()}`, storageKeys[branch]])
				)
			},
			{
				...common,
				name: 'cutover-fixtures',
				d1Databases: { LEGACY_FIXTURE: randomUUID(), ROLLBACK_FIXTURE: randomUUID() }
			},
			...branches.map((branch) => backend(branch)),
			readyBackend,
			...pagesFixtures,
			{
				modules: true,
				compatibilityDate: common.compatibilityDate,
				compatibilityFlags: common.compatibilityFlags,
				scriptPath: resolve('staging/staging-gateway-pages.mjs'),
				modulesRoot: resolve('staging'),
				name: 'staging-pages',
				routes: [publicOrigin + '/*'],
				serviceBindings: { STAGING_GATEWAY: { name: 'gateway', entrypoint: 'StagingGateway' } }
			}
		]
	};
	if (rolling) {
		for (const worker of runtimeOptions.workers.filter(({ name }) =>
			['samarinda', 'gateway'].includes(name)
		)) {
			worker.scriptPath = rolling.script;
			worker.assets = { ...worker.assets, directory: rolling.assets };
		}
	}
	runtime = new Miniflare(convertV4MiniflareOptions(runtimeOptions));
	await runtime.ready;
	async function updateFixture(name, changes) {
		const worker = runtimeOptions.workers.find((worker) => worker.name === name);
		assert.ok(worker);
		Object.assign(worker, changes);
		await runtime.setOptions(convertV4MiniflareOptions(runtimeOptions));
	}
	const alias = await runtime.dispatchFetch(stagingAlias + '//example.test/login?tab=1', {
		redirect: 'manual'
	});
	assert.equal(alias.status, 302);
	assert.equal(alias.headers.get('location'), publicOrigin + '//example.test/login?tab=1');
	assert.equal(alias.headers.get('cache-control'), 'no-store');
	await alias.body?.cancel();
	const aliasPost = await runtime.dispatchFetch(stagingAlias + '/api/veriflogin', {
		method: 'POST',
		redirect: 'manual'
	});
	assert.equal(aliasPost.status, 421, 'the old hostname must not relay mutations');
	await aliasPost.body?.cancel();
	const pausedPage = await runtime.dispatchFetch(pagesOrigin('paused') + '/login');
	assert.equal(pausedPage.status, 503);
	assert.equal(pausedPage.headers.get('x-zpos-gateway'), 'branch-paused');
	assert.equal((await pausedPage.json()).message, 'Kasir sedang dalam pemeliharaan');
	const openPage = await runtime.dispatchFetch(pagesOrigin('open') + '/login');
	assert.equal(openPage.status, 200);
	assert.equal(openPage.headers.get('x-zpos-gateway'), 'branch-open');
	assert.match(await openPage.text(), /Masuk untuk memulai sesi kasir/);
	const csrf = await runtime.dispatchFetch(pagesOrigin('open') + '/api/csrf');
	assert.equal(csrf.status, 200);
	assert.ok(typeof (await csrf.json()).token === 'string');
	const unknown = await runtime.dispatchFetch(pagesOrigin('open') + '/api/veriflogin', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ branch: 'not-a-branch' })
	});
	assert.equal(unknown.status, 400);
	await unknown.body?.cancel();
	const migrations = [];
	for (const file of (await readdir('drizzle')).filter((file) => file.endsWith('.sql')).sort()) {
		migrations.push(
			(await readFile(join('drizzle', file), 'utf8'))
				.split('--> statement-breakpoint')
				.map((sql) => sql.trim())
				.filter(Boolean)
		);
	}
	const password = randomUUID();
	const passwordHash = await bcrypt.hash(password, 4);
	const { db: preparedDb } = await seed(
		'berau',
		passwordHash,
		migrations,
		readyBackend.name,
		false
	);
	const readyProbe = readyOrigin + '/internal/cutover/connection';
	const headers = { 'x-zatiaras-relay-key': relayKeys.berau, 'x-zatiaras-relay-branch': 'berau' };
	assert.equal((await runtime.dispatchFetch(readyProbe)).status, 401);
	const readiness = await runtime.dispatchFetch(readyProbe, { headers });
	assert.equal(readiness.status, 204, 'Production-style preparation must not need a live shift');
	assert.equal(readiness.headers.get('x-zpos-operational-ready'), 'yes');
	assert.equal(readiness.headers.get('x-zpos-coordinator-shift'), 'uninitialized');
	assert.equal((await runtime.dispatchFetch(readyOrigin + '/login', { headers })).status, 503);
	assert.equal(
		(
			await runtime.dispatchFetch(readyOrigin + '/internal/maintenance/start', {
				method: 'POST',
				headers: { 'x-maintenance-secret': maintenanceSecret }
			})
		).status,
		404
	);
	assert.equal(
		await preparedDb
			.prepare("SELECT count(*) AS n FROM kiosk_shift_cutover WHERE cabang_id='berau'")
			.first('n'),
		0
	);
	assert.equal(
		await preparedDb
			.prepare("SELECT stok FROM produk WHERE cabang_id='berau' AND id='juice'")
			.first('stok'),
		5
	);
	const activatePath = readyOrigin + '/internal/cutover/activate';
	const activate = (key, method = 'POST') =>
		runtime.dispatchFetch(activatePath, {
			method,
			headers: { ...headers, 'x-zpos-cutover-activation': key }
		});
	assert.equal(
		(
			await runtime.dispatchFetch(activatePath, {
				method: 'POST',
				headers: { 'x-zpos-cutover-activation': activationSecret }
			})
		).status,
		401
	);
	assert.equal((await activate('invalid')).status, 404);
	assert.equal((await activate(activationSecret, 'GET')).status, 404);
	assert.equal(
		await preparedDb
			.prepare("SELECT count(*) AS n FROM kiosk_shift_cutover WHERE cabang_id='berau'")
			.first('n'),
		0
	);
	for (let attempt = 0; attempt < 2; attempt++) {
		const activation = await activate(activationSecret);
		assert.equal(activation.status, 204);
		assert.equal(activation.headers.get('x-zpos-coordinator-shift'), 'closed');
	}
	assert.equal(
		await preparedDb
			.prepare("SELECT count(*) AS n FROM kiosk_shift_cutover WHERE cabang_id='berau'")
			.first('n'),
		1
	);
	assert.equal(
		await preparedDb
			.prepare("SELECT count(*) AS n FROM sesi_toko WHERE cabang_id='berau' AND is_active=1")
			.first('n'),
		0
	);
	assert.equal((await runtime.dispatchFetch(readyOrigin + '/login', { headers })).status, 503);
	const loginPage = await runtime.dispatchFetch(publicOrigin + '/login');
	const loginHtml = await loginPage.text();
	assert.equal(loginPage.status, 200, loginHtml.slice(0, 1500));
	assert.match(loginHtml, /Masuk untuk memulai sesi kasir/);
	const asset = await runtime.dispatchFetch(publicOrigin + '/img/logo.svg');
	assert.equal(asset.status, 200);
	await asset.body?.cancel();
	for (const branch of branches) {
		if (branch === 'berau') unavailableBackend = '';
		const maintenance = backendOrigin(branch) + '/internal/maintenance/start';
		assert.equal((await runtime.dispatchFetch(maintenance, { method: 'POST' })).status, 404);
		const boot = () =>
			runtime.dispatchFetch(maintenance, {
				method: 'POST',
				headers: { 'x-maintenance-secret': maintenanceSecret }
			});
		assert.equal((await boot()).status, 204);
		assert.equal((await boot()).status, 204);
		const { db: initialDb, source } = await seed(branch, passwordHash, migrations);
		let db = initialDb;
		const legacySource = source !== db;
		const key = `produk/${branch}/1234.webp`;
		let bucket = await runtime.getR2Bucket('STORAGE', 'storage');
		await bucket.put(key, branch, { httpMetadata: { contentType: 'image/webp' } });
		const image = await browserCaller().fetch(`/api/upload?${new URLSearchParams({ key })}`);
		assert.equal(image.status, 200);
		assert.equal(image.headers.get('content-type'), 'image/webp');
		assert.equal(await image.text(), branch);
		assert.equal((await runtime.dispatchFetch(backendOrigin(branch) + '/login')).status, 401);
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
					lines: [
						{ productId: 'juice', qty: 1, unitPrice: 10000, portion: 'reguler', addOnIds: [] }
					]
				}
			})
		});
		assert.equal(closedCheckout.status, 409);
		assert.equal(closedCheckout.headers.get('X-Zpos-Rejected-Sale'), 'sale-while-closed');
		assert.match((await closedCheckout.json()).message, /Shift aktif sudah berubah/);
		const forbidden = await browser.fetch('/api/perangkat-kasir');
		assert.equal(forbidden.status, rolling ? 401 : 403);
		await forbidden.body?.cancel();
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
		let saleCount = 1;
		if (!rolling) {
			assert.equal(ownerScope.branch, branch);
			assert.equal(ownerScope.shiftStatus.id, shiftId);
			assert.notEqual(ownerScope.userId, userId);
			assert.equal(ownerScope.userId, ownerPayload.user.id);
			const ownerSale = {
				...requestBody,
				expectedUserId: ownerScope.userId,
				sale: { ...requestBody.sale, id: 'owner-sale-fixture' }
			};
			assert.equal((await cashierPost(ownerSale)).status, 401);
			const submitOwnerSale = () =>
				owner.fetch(kioskApi, {
					method: 'POST',
					headers: shiftHeaders,
					body: JSON.stringify(ownerSale)
				});
			const performed = await submitOwnerSale();
			assert.equal(performed.status, 200, await performed.clone().text());
			const receipt = await performed.json();
			assert.equal(receipt.receiptId, ownerSale.sale.id);
			assert.equal(receipt.receipt.total_amount, 10000);
			assert.deepEqual(await (await submitOwnerSale()).json(), receipt);
			saleCount++;
		}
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
		if (rolling && branch === 'samarinda') {
			await db
				.prepare(
					"INSERT INTO profil (id,cabang_id,username,password,role) VALUES ('rolling-cashier',?,'kasir-baru',?,'kasir')"
				)
				.bind(branch, passwordHash)
				.run();
			const oldEntrypoints = immutablePageAssets(await (await browser.fetch('/pos')).text());
			assert.ok(oldEntrypoints.every((path) => rolling.retained.has(path)));
			const [candidateApp] = (
				await readdir(resolve('.svelte-kit/cloudflare/_app/immutable/entry'))
			).filter((file) => /^app\..+\.js$/.test(file));
			assert.ok(candidateApp);
			const candidatePath = `/_app/immutable/entry/${candidateApp}`;
			assert.ok(!rolling.retained.has(candidatePath), 'Rehearsal requires distinct client builds');
			const candidateHash = immutableAssetHash(
				await readFile(join(assetDirectory, candidatePath.slice(1)))
			);
			assert.equal((await browser.fetch(candidatePath)).status, 404);
			const verifyAssets = async (paths) => {
				for (const [path, hash] of paths) {
					const res = await browser.fetch(path);
					assert.equal(res.status, 200, path);
					assert.equal(immutableAssetHash(await res.arrayBuffer()), hash, path);
				}
			};
			const criticalAssets = [
				[candidatePath, candidateHash],
				...oldEntrypoints.map((path) => [path, rolling.retained.get(path)])
			];
			await updateFixture('gateway', { assets: { ...common.assets, directory: assetDirectory } });
			await verifyAssets(criticalAssets);
			await updateFixture(branch, { scriptPath, assets: common.assets });
			assert.equal((await controlStatus()).shift.id, shiftId);
			assert.deepEqual(await (await cashierPost(requestBody)).json(), recorded);
			await updateFixture('gateway', { scriptPath });
			await assertRetiredRoute();
			const newcomer = browserCaller();
			const nextToken = (await (await newcomer.fetch('/api/csrf')).json()).token;
			const nextLogin = await newcomer.fetch('/api/veriflogin', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-csrf-token': nextToken },
				body: JSON.stringify({ branch, username: 'kasir-baru', password })
			});
			assert.equal(nextLogin.status, 200);
			const previousSession = browser.cookies.get('zatiaras_sid');
			const newSession = newcomer.cookies.get('zatiaras_sid');
			assert.ok(previousSession && newSession);
			assert.notEqual(newSession, previousSession);
			await nextLogin.body?.cancel();
			const newEntrypoints = immutablePageAssets(await (await newcomer.fetch('/pos')).text());
			assert.ok(newEntrypoints.includes(candidatePath));
			const nextUser = await (await newcomer.fetch(kioskApi)).json();
			const nextCsrf = (await (await newcomer.fetch('/api/csrf')).json()).token;
			const nextSale = {
				...requestBody,
				expectedUserId: nextUser.userId,
				sale: { ...requestBody.sale, id: 'sale-new-release' }
			};
			const submitNext = () =>
				newcomer.fetch(kioskApi, {
					method: 'POST',
					headers: { 'content-type': 'application/json', 'x-csrf-token': nextCsrf },
					body: JSON.stringify(nextSale)
				});
			const response = await submitNext();
			assert.equal(response.status, 200);
			const nextReceipt = await response.json();
			assert.equal(nextReceipt.receiptId, 'sale-new-release');
			saleCount++;
			await updateFixture(branch, { scriptPath: rolling.script });
			await updateFixture('gateway', { scriptPath: rolling.script });
			assert.equal((await controlStatus()).shift.id, shiftId);
			assert.deepEqual(await (await submitNext()).json(), nextReceipt);
			await verifyAssets(criticalAssets);
			db = await runtime.getD1Database(dbBinding(branch), branch);
			bucket = await runtime.getR2Bucket('STORAGE', 'storage');
			console.log(
				'rolling-refresh: aset dua versi, dua sesi, retry struk dan rollback kode lolos pada satu shift aktif'
			);
		}
		const salesTotal = saleCount * 10000 + customTotal;
		assert.deepEqual((await controlStatus()).shift.salesSummary, {
			cashSales: salesTotal - nonCashSales,
			nonCashSales,
			expectedCash: 100000 + salesTotal - nonCashSales,
			saleCount
		});
		await ownerShift('PATCH', { id: shiftId }, 'closed');
		await ownerShift('PATCH', { id: shiftId }, 'replayed');
		assert.deepEqual((await controlStatus()).shift, { state: 'closed' });
		// No Cron or private drain call: the durable alarm must project the entire shift.
		const closedRow = () =>
			db
				.prepare('SELECT is_active FROM sesi_toko WHERE cabang_id=? AND id=?')
				.bind(branch, shiftId)
				.first('is_active');
		// More than three events need the next scheduled alarm, not a manual drain.
		const deadline = performance.now() + (saleCount > 1 ? 80_000 : 20_000);
		while ((await closedRow()) !== 0 && performance.now() < deadline) await sleep(250);
		const total = await db
			.prepare(
				'SELECT COUNT(*) AS n,SUM(nominal) AS total FROM buku_kas WHERE cabang_id=? AND id_sesi_toko=?'
			)
			.bind(branch, shiftId)
			.first();
		assert.deepEqual({ ...total }, { n: saleCount, total: salesTotal });
		if (branch === 'berau') {
			const { results } = await db
				.prepare(
					`SELECT t.produk_id, t.nama_kustom, t.jumlah, t.nominal
					FROM transaksi_kasir t JOIN buku_kas b
					ON b.id = t.buku_kas_id AND b.cabang_id = t.cabang_id
					WHERE t.cabang_id = ? AND b.idempotency_key = ? AND t.nama_kustom = ?`
				)
				.bind(branch, 'kiosk:pos-qris-fixture', customLine.customName)
				.all();
			assert.deepEqual(
				results.map((row) => ({ ...row })),
				[
					{
						produk_id: null,
						nama_kustom: customLine.customName,
						jumlah: customLine.qty,
						nominal: customTotal
					}
				]
			);
		}
		assert.equal(
			await db
				.prepare('SELECT is_active FROM sesi_toko WHERE cabang_id=? AND id=?')
				.bind(branch, shiftId)
				.first('is_active'),
			0
		);
		assert.equal(
			await db
				.prepare("SELECT stok FROM produk WHERE cabang_id=? AND id='juice'")
				.bind(branch)
				.first('stok'),
			5 - saleCount
		);
		const day = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
		const report = await owner.fetch(`/api/reports/aggregate?start_date=${day}&end_date=${day}`);
		assert.equal(report.status, 200);
		assert.equal((await report.json()).summary.pendapatan, salesTotal);
		const wrongReport = await owner.fetch(
			`/api/reports/aggregate?branch=${other}&start_date=${day}&end_date=${day}`
		);
		assert.equal(wrongReport.status, 403);
		await wrongReport.body?.cancel();
		if (legacySource) {
			const legacyOpen = (target) =>
				target
					.prepare(
						"INSERT INTO sesi_toko(id,cabang_id,waktu_buka,kas_awal,is_active) VALUES('legacy-reopened',?,'2026-01-01T00:00:00Z',0,1)"
					)
					.bind(branch)
					.run();
			await assert.rejects(() => legacyOpen(source), /KIOS_CUTOVER_PAUSED/);
			await assert.rejects(() => legacyOpen(db), /KIOS_CUTOVER_PAUSED/);
			const [coordinator, rollback] = await Promise.all([
				owner.fetch('/api/perangkat-kasir'),
				runtime.getD1Database('ROLLBACK_FIXTURE', 'cutover-fixtures')
			]);
			assert.equal(coordinator.status, 200);
			assert.deepEqual(await coordinator.json(), { shift: 'closed', pending: 0, paused: false });
			await restoreOwnedSnapshot(db, rollback);
			const readLedger = (target) =>
				target
					.prepare(
						'SELECT nominal,receipt_snapshot,nomor_harian FROM buku_kas WHERE cabang_id=? AND id_sesi_toko=?'
					)
					.bind(branch, shiftId)
					.all();
			const [original, restored, legacy] = await Promise.all([
				readLedger(db),
				readLedger(rollback),
				readLedger(source)
			]);
			assert.equal(original.results.length, saleCount);
			for (const saleRow of original.results) {
				assert.equal(saleRow.nominal, 10000);
				assert.ok(saleRow.receipt_snapshot);
				assert.ok(saleRow.nomor_harian > 0);
			}
			assert.deepEqual(restored.results, original.results);
			assert.deepEqual(legacy.results, []);
			// Reopen only the verified rollback copy. Both other local D1s remain fenced.
			await rollback
				.prepare('DELETE FROM kiosk_shift_cutover WHERE cabang_id=?')
				.bind(branch)
				.run();
			await legacyOpen(rollback);
			await assert.rejects(() => legacyOpen(db), /KIOS_CUTOVER_PAUSED/);
			await assert.rejects(() => legacyOpen(source), /KIOS_CUTOVER_PAUSED/);
			console.log(
				'cutover-fixtures: Balikpapan export/replay ulang menyimpan transaksi, struk, nomor pesanan, dan stok'
			);
		}
		const oldId = 'archive-shared-fixture';
		await db
			.prepare(
				"INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,nominal,jenis) VALUES(?,?,'2024-06-01T02:00:00Z','manual','pemasukan',3000,'usaha')"
			)
			.bind(oldId, branch)
			.run();
		const csrfOwner = (await (await owner.fetch('/api/csrf')).json()).token;
		const archived = await owner.fetch('/api/archive', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-csrf-token': csrfOwner },
			body: JSON.stringify({ before_year: 2025 })
		});
		const result = await archived.json();
		assert.equal(archived.status, 200, JSON.stringify(result));
		assert.equal(result.count, 1);
		assert.match(result.key, new RegExp(`^arsip/${branch}/`));
		const snapshot = await bucket.get(result.key);
		assert.equal(snapshot.customMetadata.branch, branch);
		assert.equal(
			await db
				.prepare('SELECT id FROM buku_kas WHERE cabang_id=? AND id=?')
				.bind(branch, oldId)
				.first('id'),
			null
		);
		const download = await owner.fetch(
			`/api/archive/download?${new URLSearchParams({ job_id: result.job_id })}`
		);
		assert.equal(download.status, 200);
		assert.deepEqual(await download.json(), await snapshot.json());
		if (branch === 'berau') {
			await db
				.prepare(
					"INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,nominal,jenis) VALUES('archive-corrupt',?,'2023-06-01T02:00:00Z','manual','pemasukan',3000,'usaha')"
				)
				.bind(branch)
				.run();
			corruptArchiveReadback = true;
			try {
				const failed = await owner.fetch('/api/archive', {
					method: 'POST',
					headers: { 'content-type': 'application/json', 'x-csrf-token': csrfOwner },
					body: JSON.stringify({ before_year: 2024 })
				});
				assert.equal(failed.status, 500);
				await failed.body?.cancel();
				assert.equal(
					await db
						.prepare("SELECT nominal FROM buku_kas WHERE cabang_id=? AND id='archive-corrupt'")
						.bind(branch)
						.first('nominal'),
					3000
				);
			} finally {
				corruptArchiveReadback = false;
			}
		}
		if (!rolling && branch === 'balikpapan') {
			const stockApi = `/api/pengaturan/stok?branch=${branch}`;
			const stockBalance = () =>
				db
					.prepare('SELECT stok FROM produk WHERE cabang_id=? AND id=?')
					.bind(branch, 'juice')
					.first('stok');
			const available = await stockBalance();
			assert.ok(Number.isInteger(available) && available > 0 && available < 99);
			const inventoryShift = 'stock-policy-fixture';
			await ownerShift('POST', { id: inventoryShift, openingCash: 0 }, 'opened');
			const item = requestBody.sale.lines[0];
			const lastStock = await cashierPost({
				...requestBody,
				sale: {
					...requestBody.sale,
					id: 'last-stock-fixture',
					shiftId: inventoryShift,
					cash: available * item.unitPrice,
					lines: [{ ...item, qty: available }]
				}
			});
			assert.equal(lastStock.status, 200, await lastStock.clone().text());
			const pendingSale = {
				...requestBody,
				sale: {
					...requestBody.sale,
					id: 'ignored-stock-fixture',
					shiftId: inventoryShift,
					cash: item.qty * item.unitPrice,
					lines: [item]
				}
			};
			assert.equal((await cashierPost(pendingSale)).status, 409);
			const before = (await (await owner.fetch(stockApi)).json()).data;
			assert.equal(before.mode, 'tracked');
			const disable = (caller = owner, token = csrfOwner, target = branch) =>
				caller.fetch('/api/pengaturan/stok', {
					method: 'PUT',
					headers: { 'content-type': 'application/json', 'x-csrf-token': token },
					body: JSON.stringify({
						branch: target,
						mode: 'ignored',
						expected_revision: before.revision
					})
				});
			assert.equal((await disable(owner, '')).status, 403);
			assert.equal((await disable(browser, cashierToken)).status, 403);
			assert.equal((await disable(owner, csrfOwner, other)).status, 403);
			for (const response of await Promise.all([disable(), disable()])) {
				assert.equal(response.status, 200, await response.clone().text());
				const { data } = await response.json();
				assert.equal(data.mode, 'ignored');
				assert.equal(data.revision, before.revision + 1);
			}
			assert.equal((await (await browser.fetch(stockApi)).json()).data.mode, 'ignored');
			const postDisable = await cashierPost(pendingSale);
			assert.equal(postDisable.status, 200, await postDisable.clone().text());
			const ignoredReceipt = await postDisable.json();
			assert.equal(ignoredReceipt.receiptId, pendingSale.sale.id);
			assert.deepEqual(await (await cashierPost(pendingSale)).json(), ignoredReceipt);
			const projectedSale = () =>
				db
					.prepare(
						'SELECT stock_policy_mode FROM buku_kas WHERE cabang_id = ? AND idempotency_key = ?'
					)
					.bind(branch, `kiosk:${pendingSale.sale.id}`)
					.first('stock_policy_mode');
			const until = performance.now() + 80000;
			while (!(await projectedSale()) && performance.now() < until) await sleep(250);
			assert.equal(await projectedSale(), 'ignored');
			assert.equal(await stockBalance(), 0);
			assert.equal(
				await db
					.prepare('SELECT COUNT(*) AS n FROM stock_policy_transitions WHERE cabang_id = ?')
					.bind(branch)
					.first('n'),
				1
			);

			const reconApi = '/api/pengaturan/stok/reconciliation';
			const reconRequest = (path, method, body, caller = owner, token = csrfOwner) =>
				caller.fetch(path, {
					method,
					headers: { 'content-type': 'application/json', 'x-csrf-token': token },
					body: JSON.stringify(body)
				});
			const created = await reconRequest(reconApi, 'POST', { branch });
			assert.equal(created.status, 200, await created.clone().text());
			const job = (await created.json()).data;
			const jobPath = `${reconApi}/${job.id}`;
			const finalize = (caller = owner, token = csrfOwner, target = branch) =>
				reconRequest(
					`${jobPath}/finalize`,
					'POST',
					{ branch: target, expected_policy_revision: job.expected_policy_revision },
					caller,
					token
				);
			assert.equal((await finalize()).status, 409, 'all counts must be supplied');
			const counted = await reconRequest(`${jobPath}/items`, 'PUT', {
				branch,
				items: job.items.map((item) => ({
					entity_type: item.entity_type,
					entity_id: item.entity_id,
					counted_quantity: item.entity_id === 'juice' ? 1 : 0
				}))
			});
			assert.equal(counted.status, 200, await counted.clone().text());
			assert.equal((await finalize(owner, '')).status, 403);
			assert.equal((await finalize(browser, cashierToken)).status, 403);
			assert.equal((await finalize(owner, csrfOwner, other)).status, 403);
			assert.equal(
				(await finalize()).status,
				409,
				'an open shift must block inventory replacement'
			);
			await ownerShift('PATCH', { id: inventoryShift }, 'closed');
			const pending = async () =>
				(await (await owner.fetch('/api/perangkat-kasir')).json()).pending;
			const emptyBy = performance.now() + 75000;
			while ((await pending()) !== 0 && performance.now() < emptyBy) await sleep(250);
			assert.equal(await pending(), 0, 'closing shift must project before re-enabling');
			await db
				.prepare(
					`CREATE TRIGGER fail_recount_projection BEFORE UPDATE ON stock_policy
				WHEN NEW.mode = 'tracked' BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECOUNT_FAILURE'); END`
				)
				.run();
			try {
				assert.equal((await finalize()).status, 503);
				assert.equal((await (await owner.fetch(stockApi)).json()).data.mode, 'ignored');
				assert.equal(await stockBalance(), 0);
				assert.equal(await pending(), 1);
				const blocked = await owner.fetch(control, {
					method: 'POST',
					headers: shiftHeaders,
					body: JSON.stringify({ id: 'blocked-for-recount', openingCash: 0 })
				});
				assert.equal(blocked.status, 409);
				assert.match((await blocked.json()).message, /Rekonsiliasi stok belum selesai/);
			} finally {
				await db.prepare('DROP TRIGGER fail_recount_projection').run();
			}
			for (const response of await Promise.all([finalize(), finalize()])) {
				assert.equal(response.status, 200, await response.clone().text());
				assert.equal((await response.json()).data.status, 'applied');
			}
			assert.equal((await (await owner.fetch(stockApi)).json()).data.mode, 'tracked');
			assert.equal(await stockBalance(), 1);
			assert.equal(
				await db
					.prepare(
						'SELECT COUNT(*) AS n FROM produk_mutasi WHERE cabang_id = ? AND referensi_id = ?'
					)
					.bind(branch, job.id)
					.first('n'),
				1
			);
			const trackedShift = 'after-reconciliation-fixture';
			await ownerShift('POST', { id: trackedShift, openingCash: 0 }, 'opened');
			const saleAfterRecount = {
				...pendingSale,
				sale: { ...pendingSale.sale, id: 'after-recount-sale', shiftId: trackedShift }
			};
			assert.equal((await cashierPost(saleAfterRecount)).status, 200);
			assert.equal(
				(
					await cashierPost({
						...saleAfterRecount,
						sale: { ...saleAfterRecount.sale, id: 'above-reconciled-stock' }
					})
				).status,
				409
			);
			const purchaseInput = {
				bahan_id: 'fixture-syrup',
				arah: 'tambah',
				jumlah: 100,
				satuan: 'gram',
				operation_key: 'syrup-purchase-fixture',
				update_hpp: true,
				kas: { nominal: 5000, jenis: 'beban_usaha', metode_bayar: 'tunai' }
			};
			const buy = (payload = purchaseInput, caller = owner, token = csrfOwner, target = branch) =>
				reconRequest('/api/bahan/purchase', 'POST', { branch: target, payload }, caller, token);
			const syrupSale = {
				...saleAfterRecount,
				sale: {
					...saleAfterRecount.sale,
					id: 'syrup-replenished-sale',
					cash: 15000,
					lines: [{ ...item, productId: 'syrup-menu', unitPrice: 15000, qty: 1 }]
				}
			};
			assert.equal((await cashierPost(syrupSale)).status, 409);
			assert.equal((await buy(purchaseInput, owner, '')).status, 403);
			assert.equal((await buy(purchaseInput, browser, cashierToken)).status, 403);
			assert.equal((await buy(purchaseInput, owner, csrfOwner, other)).status, 403);
			const ingredient = () =>
				db
					.prepare(
						'SELECT stok_saat_ini, biaya_per_satuan FROM bahan WHERE cabang_id = ? AND id = ?'
					)
					.bind(branch, purchaseInput.bahan_id)
					.first();
			const purchaseLedger = () =>
				db
					.prepare('SELECT id, nominal FROM buku_kas WHERE cabang_id = ? AND idempotency_key = ?')
					.bind(branch, `purchase:${purchaseInput.operation_key}`)
					.first();
			await db
				.prepare(
					`CREATE TRIGGER fail_purchase_projection BEFORE INSERT ON buku_kas
				WHEN NEW.idempotency_key = 'purchase:syrup-purchase-fixture'
				BEGIN SELECT RAISE(ABORT, 'FIXTURE_PURCHASE_FAILURE'); END`
				)
				.run();
			let receipt;
			try {
				const accepted = await Promise.all([buy(), buy()]);
				for (const response of accepted)
					assert.equal(response.status, 200, await response.clone().text());
				const receipts = await Promise.all(accepted.map((response) => response.json()));
				[receipt] = receipts;
				assert.deepEqual(receipts.map((r) => r.duplicate).sort(), [false, true]);
				assert.ok(
					receipts.every(
						(r) => r.pending_sync && r.mutasi_id === receipt.mutasi_id && r.stok_setelah === 100
					)
				);
				assert.equal(await purchaseLedger(), null);
				assert.equal(
					(await ingredient()).stok_saat_ini,
					0,
					'the failed cash write rolls back ingredients'
				);
				assert.equal(
					(await cashierPost(syrupSale)).status,
					200,
					'the coordinator already owns the replenished stock'
				);
			} finally {
				await db.prepare('DROP TRIGGER fail_purchase_projection').run();
			}
			assert.equal((await buy({ ...purchaseInput, jumlah: 200 })).status, 409);
			const replay = await buy();
			assert.equal(replay.status, 200, await replay.clone().text());
			const synced = await replay.json();
			assert.equal(synced.pending_sync, false);
			assert.equal(synced.mutasi_id, receipt.mutasi_id);
			assert.equal(synced.kas_id, receipt.kas_id);
			assert.equal((await purchaseLedger()).nominal, 5000);
			assert.equal((await ingredient()).biaya_per_satuan, 50);
			assert.equal((await ingredient()).stok_saat_ini, 50);
			assert.equal(
				await db
					.prepare(
						'SELECT COUNT(*) AS n FROM bahan_mutasi WHERE cabang_id = ? AND operation_key = ?'
					)
					.bind(branch, purchaseInput.operation_key)
					.first('n'),
				1
			);
			await ownerShift('PATCH', { id: trackedShift }, 'closed');
		}
		console.log(`branch-account-compiled: ${branch} login, struk, shift, D1 dan arsip R2 cocok`);
	}
} finally {
	try {
		await runtime?.dispose();
	} finally {
		await rm(fixtures, { recursive: true, force: true });
		if (previousBuildCopy) await rm(previousBuildCopy, { recursive: true, force: true });
	}
}
