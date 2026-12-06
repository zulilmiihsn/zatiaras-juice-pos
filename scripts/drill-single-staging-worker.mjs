import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
	buildBranchStagingConfigs,
	STAGING_PUBLIC_ORIGIN
} from './branch-account-staging-config.mjs';
import { ARTIFACT_ROOT, readManifest } from './preflight-release.mjs';
import { snapshotBuiltAssets } from './test-fixtures/compiled-browser.mjs';
import { immutableAssetHash } from './pages-release-assets.mjs';
import { uploadWorkerVersion, deployWorkerVersion } from './deploy-branch-worker-cli.mjs';
import { soleWorkerVersion, rolloutWorkerVersions } from './rolling-worker-versions.mjs';

export function selectedBackend(mode, configs) {
	assert.ok(mode === 'single:samarinda' || mode === 'single:berau', 'Cabang latihan tidak valid');
	const branch = mode.slice(7);
	const config = configs.backends[branch];
	assert.equal(config.name, `zpos-${branch}-staging`);
	assert.equal(config.vars.BRANCH_ACCOUNT_IDENTITY, branch);
	assert.equal(config.vars.BRANCH_PUBLIC_ORIGIN, STAGING_PUBLIC_ORIGIN);
	assert.equal(config.d1_databases.length, 1);
	assert.equal(config.d1_databases[0].database_name, config.name);
	return { branch, config };
}

async function main() {
	assert.equal(process.env.GITHUB_ACTIONS, 'true');
	assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
	const sha = process.env.RELEASE_COMMIT_SHA;
	assert.match(sha, /^[a-f0-9]{40}$/);
	const manifest = readManifest();
	assert.equal(manifest.commit_sha, sha);
	const token = process.env.STAGING_TARGET_TOKEN;
	assert.ok(token && process.env.RUNNER_TEMP);
	const dir = await mkdtemp(join(process.env.RUNNER_TEMP, 'single-worker-'));
	try {
		const publicAssets = join(dir, 'assets');
		const configs = buildBranchStagingConfigs({
			...JSON.parse(process.env.BRANCH_STAGING_INVENTORY),
			main: resolve('staging/branch-account-worker.mjs'),
			storageMain: resolve('staging/branch-storage-worker.ts'),
			publicAssets
		});
		const { branch, config } = selectedBackend(process.env.STAGING_DRILL_MODE, configs);
		async function cloud(path) {
			const r = await fetch(
				`https://api.cloudflare.com/client/v4/accounts/${config.account_id}/${path}`,
				{
					headers: { authorization: `Bearer ${token}` },
					redirect: 'error',
					signal: AbortSignal.timeout(12000)
				}
			);
			const body = await r.json();
			assert.ok(r.ok && body.success, `Pemeriksaan Cloudflare gagal (HTTP ${r.status})`);
			return body.result;
		}
		const [binding] = config.d1_databases;
		const db = await cloud(`d1/database/${binding.database_id}`);
		assert.equal(db.uuid, binding.database_id);
		assert.equal(db.name, config.name);
		const root = `workers/scripts/${config.name}`;
		const active = async () => soleWorkerVersion(await cloud(`${root}/deployments`));
		const before = await active();
		// Do not provision or redirect an existing backend to a different shard.
		const settings = await cloud(`${root}/settings`);
		const bindings = settings.bindings.filter((b) => b.type === 'd1');
		assert.equal(bindings.length, 1);
		assert.equal(bindings[0].id, db.uuid);
		assert.equal(bindings[0].name, binding.binding);
		// Pages and the gateway stay in place. A candidate requiring unpublished chunks cannot proceed.
		const assets = Object.entries(manifest.files).filter(([path]) =>
			path.startsWith('_app/immutable/')
		);
		assert.ok(assets.some(([path]) => path.startsWith('_app/immutable/entry/')));
		for (let i = 0; i < assets.length; i += 6)
			await Promise.all(
				assets.slice(i, i + 6).map(async ([path, hash]) => {
					const r = await fetch(`${STAGING_PUBLIC_ORIGIN}/${path}`, {
						redirect: 'error',
						signal: AbortSignal.timeout(12000)
					});
					assert.ok(r.ok, `Aset staging tidak tersedia: ${path}`);
					assert.equal(immutableAssetHash(await r.arrayBuffer()), hash);
				})
			);
		await snapshotBuiltAssets(resolve(ARTIFACT_ROOT), publicAssets);
		const file = join(dir, 'wrangler.json');
		await writeFile(file, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
		const next = await uploadWorkerVersion(config.name, file, token, sha);
		await rolloutWorkerVersions([{ branch, before, next }], {
			active,
			promote: async (target, to) =>
				deployWorkerVersion(config.name, file, token, {
					from: to === next ? before : next,
					to,
					active
				}),
			verify: async () => {
				// Use a public read through Pages and confirm the deployment independently at the provider.
				const r = await fetch(`${STAGING_PUBLIC_ORIGIN}/api/csrf`, {
					redirect: 'error',
					signal: AbortSignal.timeout(12000)
				});
				assert.equal(r.status, 200);
				const { token: csrf } = await r.json();
				assert.equal(typeof csrf, 'string');
				const login = await fetch(`${STAGING_PUBLIC_ORIGIN}/api/veriflogin`, {
					method: 'POST',
					redirect: 'error',
					signal: AbortSignal.timeout(12000),
					headers: {
						origin: STAGING_PUBLIC_ORIGIN,
						'content-type': 'application/json',
						'x-csrf-token': csrf,
						cookie: r.headers
							.getSetCookie()
							.map((c) => c.split(';')[0])
							.join('; ')
					},
					body: JSON.stringify({ branch, username: `smoke-${randomUUID()}`, password: 'invalid' })
				});
				assert.equal(login.status, 401);
				assert.equal((await login.json()).code, 'INVALID_CREDENTIALS');
			}
		});
		console.log(
			`${branch}: staging ${config.name} ${before} -> ${next}; Pages dan gateway tidak di-deploy.`
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
