// Owned Workerd resources only: a compiled gateway and three fully isolated application workers.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import bcrypt from 'bcryptjs';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { snapshotBuiltAssets, verifyBuiltSnapshot } from './test-fixtures/compiled-browser.mjs';
import { mergeVerifiedImmutableAssets } from './pages-release-assets.mjs';
import { wranglerInvocation } from './wrangler-cli.mjs';
import { verifyPreparedBackend, verifyGatewayRouting } from './fixtures/branch-account/gateway.mjs';
import { verifyBranchAccount } from './fixtures/branch-account/branch-scenario.mjs';
import {
	branches,
	publicOrigin,
	stagingAlias,
	backendOrigin,
	dbBinding
} from './fixtures/branch-account/topology.mjs';
import { restoreOwnedSnapshot } from './fixtures/branch-account/restore-snapshot.mjs';

const storageOrigin = 'https://storage.branch.test';
const secret = () => randomBytes(32).toString('hex');
const maintenanceSecret = secret();
const storageKeys = Object.fromEntries(branches.map((branch) => [branch, secret()]));
const relayKeys = Object.fromEntries(branches.map((branch) => [branch, secret()]));
const stockToken = randomUUID();
const fixtures = await mkdtemp(join(tmpdir(), 'zpos-branch-compiled-'));
let runtime;
let previousBuildCopy;
let unavailableBackend = backendOrigin('berau');
let corruptArchiveReadback = false;
const setCorruptArchiveReadback = (value) => {
	corruptArchiveReadback = value;
};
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
			WEB_ORDERS_TOKEN: stockToken,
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
	await verifyGatewayRouting({ pagesOrigin, runtime });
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
	await verifyPreparedBackend({
		passwordHash,
		migrations,
		readyBackend,
		readyOrigin,
		activationSecret,
		seed,
		relayKeys,
		runtime,
		maintenanceSecret
	});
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
		await verifyBranchAccount({
			initialDb,
			source,
			rolling,
			branch,
			password,
			readyOrigin,
			passwordHash,
			assetDirectory,
			updateFixture,
			common,
			scriptPath,
			stockToken,
			runtime,
			browserCaller,
			unavailableBackend,
			relayKeys,
			setCorruptArchiveReadback
		});
	}
} finally {
	try {
		await runtime?.dispose();
	} finally {
		await rm(fixtures, { recursive: true, force: true });
		if (previousBuildCopy) await rm(previousBuildCopy, { recursive: true, force: true });
	}
}
