import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildBranchStagingConfigs } from './branch-account-staging-config.mjs';
import { snapshotBuiltAssets } from './test-fixtures/compiled-browser.mjs';
import { wrangler } from './deploy-branch-worker-cli.mjs';
import { deployBranchStagingPages } from './deploy-branch-staging-pages.mjs';
import { immutableAssetHash, mergeVerifiedImmutableAssets } from './pages-release-assets.mjs';
import {
	ARTIFACT_ROOT,
	MANIFEST_PATH,
	MANIFEST_SCHEMA,
	readManifest
} from './preflight-release.mjs';

if (process.env.GITHUB_ACTIONS !== 'true')
	throw new Error('Deploy staging lintas akun hanya melalui workflow GitHub');

const branches = ['samarinda', 'balikpapan', 'berau'];
const inventory = JSON.parse(process.env.BRANCH_STAGING_INVENTORY ?? 'null');
const master = process.env.BRANCH_STAGING_KEY;
if (!inventory?.gateway || !inventory.backends || !/^[a-f0-9]{64}$/.test(master ?? ''))
	throw new Error('Inventori atau kunci staging belum siap');
const tokens = Object.fromEntries(
	branches.map((branch) => [branch, process.env[`BRANCH_CF_TOKEN_${branch.toUpperCase()}`]])
);
if (Object.values(tokens).some((token) => !token))
	throw new Error('Token akun staging belum lengkap');
const derive = (purpose) => createHmac('sha256', master).update(purpose).digest('hex');
const previousSha = process.env.ZPOS_STAGING_ROLLING_PREVIOUS_SHA;
const delays = [0, 2000, 4000, 8000, 16000, 30000];
const temporary = await mkdtemp(join(tmpdir(), 'zpos-branch-deploy-'));

try {
	const publicAssets = join(temporary, 'assets');
	const configs = buildBranchStagingConfigs({
		...inventory,
		main: resolve('staging/branch-account-worker.mjs'),
		storageMain: resolve('staging/branch-storage-worker.ts'),
		publicAssets
	});
	const prod = await readFile('wrangler.pages.jsonc', 'utf8');
	for (const branch of branches) {
		const config = configs.backends[branch];
		const [db] = config.d1_databases;
		const bucket = config.r2_buckets?.[0]?.bucket_name;
		if (db.database_name !== `zpos-${branch}-staging` || prod.includes(db.database_id))
			throw new Error(`${branch}: target D1 bukan staging khusus`);
		const response = await fetch(
			`https://api.cloudflare.com/client/v4/accounts/${config.account_id}/d1/database/${db.database_id}`,
			{ headers: { authorization: `Bearer ${tokens[branch]}` }, signal: AbortSignal.timeout(12000) }
		);
		const identity = await response.json();
		if (
			!response.ok ||
			!identity.success ||
			identity.result?.name !== db.database_name ||
			identity.result?.uuid !== db.database_id
		)
			throw new Error(
				`${branch}: identitas D1 staging tidak terverifikasi (HTTP ${response.status})`
			);
		if (bucket) {
			const r2 = await fetch(
				`https://api.cloudflare.com/client/v4/accounts/${config.account_id}/r2/buckets/${bucket}`,
				{
					headers: { authorization: `Bearer ${tokens[branch]}` },
					signal: AbortSignal.timeout(12000)
				}
			);
			if (!r2.ok || (await r2.json()).result?.name !== bucket)
				throw new Error(`${branch}: identitas R2 staging tidak terverifikasi (HTTP ${r2.status})`);
		}
	}
	if (
		configs.gateway.name !== 'zpos-gateway-staging' ||
		configs.gateway.account_id !== configs.backends.samarinda.account_id
	)
		throw new Error('Identitas gateway staging tidak cocok');
	await snapshotBuiltAssets(resolve(ARTIFACT_ROOT), publicAssets);
	const previousEntryHashes = new Map();
	const entryHashes = new Map();
	if (previousSha) {
		assert.ok(process.env.RUNNER_TEMP, 'Latihan rolling memerlukan artifact GitHub Actions');
		assert.match(previousSha, /^[a-f0-9]{40}$/);
		const oldRoot = join(process.env.RUNNER_TEMP, 'zpos-staging-previous-release');
		const oldManifest = readManifest(join(oldRoot, MANIFEST_PATH));
		const nextManifest = readManifest();
		assert.equal(oldManifest.schema, MANIFEST_SCHEMA);
		assert.equal(oldManifest.commit_sha, previousSha);
		assert.equal(oldManifest.artifact_root, ARTIFACT_ROOT);
		assert.deepEqual(
			oldManifest.config_checksums,
			nextManifest.config_checksums,
			'Latihan rolling tidak mengubah konfigurasi'
		);
		assert.deepEqual(
			oldManifest.migration_checksums,
			nextManifest.migration_checksums,
			'Latihan rolling tidak mengubah skema'
		);
		const retained = await mergeVerifiedImmutableAssets(
			join(oldRoot, ARTIFACT_ROOT),
			publicAssets,
			oldManifest.files
		);
		for (const [path, hash] of retained) {
			if (!path.startsWith('/_app/immutable/entry/')) continue;
			previousEntryHashes.set(path, hash);
			entryHashes.set(path, hash);
		}
		for (const [path, hash] of Object.entries(nextManifest.files)) {
			if (path.startsWith('_app/immutable/entry/')) entryHashes.set(`/${path}`, hash);
		}
		assert.ok(
			Object.keys(nextManifest.files).some(
				(file) => file.startsWith('_app/immutable/entry/app.') && !retained.has(`/${file}`)
			),
			'Latihan memerlukan dua build klien berbeda'
		);
	}
	async function deploy(name, config, token, secrets) {
		const file = join(temporary, `${name}.json`);
		await writeFile(file, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
		wrangler(name, file, token, previousSha ? ['deploy', '--keep-vars'] : ['deploy']);
		if (!previousSha) wrangler(name, file, token, ['secret', 'bulk'], JSON.stringify(secrets));
		console.log(`${name}: Worker staging tersedia`);
	}
	const gatewaySecrets = {
		BRANCH_ROUTE_SECRET: derive('route'),
		...Object.fromEntries(
			branches.map((branch) => [`BRANCH_RELAY_${branch.toUpperCase()}`, derive(`relay:${branch}`)])
		)
	};
	const { BRANCH_PUBLIC_ORIGIN: origin, BRANCH_STAGING_ALIAS_ORIGIN: alias } = configs.gateway.vars;
	const read = (url) => fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(8_000) });
	async function verifyEntryHashes(hashes) {
		for (const [path, hash] of hashes) {
			const response = await read(origin + path);
			if (!response.ok) {
				await response.body?.cancel();
				throw Error(`Aset rolling ${path}: HTTP ${response.status}`);
			}
			assert.equal(
				immutableAssetHash(await response.arrayBuffer()),
				hash,
				`Hash aset rolling berbeda: ${path}`
			);
		}
	}
	async function prepareRollingGateway() {
		await verifyEntryHashes(previousEntryHashes);
		await deploy('gateway-rolling', configs.gateway, tokens.samarinda);
		let lastFailure;
		for (const delay of delays) {
			if (delay) await sleep(delay);
			try {
				await verifyEntryHashes(entryHashes);
				console.log('Aset dua versi terverifikasi di URL staging sebelum Worker cabang diganti.');
				return;
			} catch (cause) {
				lastFailure = cause;
			}
		}
		throw lastFailure;
	}
	// Reserve and publish the exact Pages hostname before moving the public origin.
	await deployBranchStagingPages({
		config: configs.pages,
		account: configs.gateway.account_id,
		token: tokens.samarinda,
		temporary,
		sha: process.env.RELEASE_COMMIT_SHA ?? '',
		previousSha,
		prepareGateway: previousSha
			? prepareRollingGateway
			: () =>
					deploy(
						'gateway-bootstrap',
						{
							...configs.gateway,
							vars: { ...configs.gateway.vars, BRANCH_PUBLIC_ORIGIN: alias }
						},
						tokens.samarinda,
						gatewaySecrets
					)
	});
	if (configs.storage && !previousSha) {
		const [bucket] = configs.storage.r2_buckets;
		const response = await fetch(
			`https://api.cloudflare.com/client/v4/accounts/${configs.storage.account_id}/r2/buckets/${bucket.bucket_name}`,
			{
				headers: { authorization: `Bearer ${tokens.samarinda}` },
				signal: AbortSignal.timeout(12000)
			}
		);
		const identity = await response.json();
		if (!response.ok || !identity.success || identity.result?.name !== bucket.bucket_name)
			throw new Error(
				`Identitas bucket R2 bersama staging tidak terverifikasi (HTTP ${response.status})`
			);
		await deploy(
			'storage',
			configs.storage,
			tokens.samarinda,
			Object.fromEntries(
				branches.map((branch) => [
					`STORAGE_SECRET_${branch.toUpperCase()}`,
					derive(`storage:${branch}`)
				])
			)
		);
	}
	for (const branch of branches) {
		await deploy(branch, configs.backends[branch], tokens[branch], {
			...(configs.storage ? { BRANCH_STORAGE_SECRET: derive(`storage:${branch}`) } : {}),
			BRANCH_RELAY_SECRET: derive(`relay:${branch}`),
			BRANCH_MAINTENANCE_SECRET: derive(`maintenance:${branch}`),
			POS_PRICE_SIGNING_KEY: derive(`price:${branch}`)
		});
		if (previousSha) continue;
		const origin = configs.gateway.vars[`BRANCH_ORIGIN_${branch.toUpperCase()}`];
		const target = new URL('/internal/maintenance/start', origin);
		let status;
		// Deploy and secret upload return before the new version necessarily reaches the edge.
		// Start is idempotent; retry only responses compatible with a still-propagating version.
		for (const delay of [0, 2000, 4000, 8000, 16000]) {
			if (delay) await sleep(delay);
			const response = await fetch(target, {
				method: 'POST',
				redirect: 'manual',
				headers: { 'x-maintenance-secret': derive(`maintenance:${branch}`) },
				signal: AbortSignal.timeout(12000)
			});
			status = response.status;
			await response.body?.cancel();
			if (status === 204 || ![404, 503].includes(status)) break;
		}
		if (status !== 204)
			throw new Error(`${branch}: alarm maintenance belum aktif (HTTP ${status})`);
		console.log(`${branch}: alarm maintenance staging aktif`);
	}
	if (!previousSha) await deploy('gateway', configs.gateway, tokens.samarinda, gatewaySecrets);
	let reachable = false;
	for (const delay of delays) {
		if (delay) await sleep(delay);
		try {
			const [login, csrf, asset, redirect] = await Promise.all([
				read(`${origin}/login`),
				read(`${origin}/api/csrf`),
				read(`${origin}/_app/version.json`),
				read(`${alias}/login?from=staging`)
			]);
			const loginHtml = await login.text();
			const csrfBody = await csrf.json().catch(() => null);
			const version = await asset.json().catch(() => null);
			await redirect.body?.cancel();
			reachable =
				login.ok &&
				loginHtml.includes('Masuk untuk memulai sesi kasir') &&
				csrf.ok &&
				typeof csrfBody?.token === 'string' &&
				asset.ok &&
				typeof version?.version === 'string' &&
				redirect.status === 302 &&
				redirect.headers.get('location') === `${origin}/login?from=staging`;
		} catch {
			// The newly published hostname may not have reached DNS or the edge yet.
		}
		if (reachable) break;
	}
	if (!reachable) throw new Error('Login, CSRF, aset, atau redirect staging belum terverifikasi.');
	if (previousSha) {
		await verifyEntryHashes(entryHashes);
		await writeFile(
			join(process.env.RUNNER_TEMP, 'zpos-rolling-staging-proof.json'),
			JSON.stringify({
				schema: 1,
				target: 'branch-account-staging',
				previous: previousSha,
				candidate: process.env.RELEASE_COMMIT_SHA
			}),
			{ flag: 'wx', mode: 0o600 }
		);
	}
	console.log(`Staging: ${origin}/login (login, CSRF, aset, dan redirect terverifikasi)`);
} finally {
	await rm(temporary, { recursive: true, force: true });
}
