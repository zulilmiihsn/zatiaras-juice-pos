// Deploy exactly ONE production branch Worker (samarinda or berau) without touching Balikpapan,
// the other sibling Worker, or Pages. Receives ONLY the single target branch's Cloudflare token.
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
	buildSingleProductionBackendConfig,
	legacyProductionOrigin
} from './branch-production-candidate-config.mjs';
import { deployWorkerVersion, uploadWorkerVersion } from './deploy-branch-worker-cli.mjs';
import {
	applicationEntrypoint,
	immutableAssetHash,
	immutablePageAssets
} from './pages-release-assets.mjs';
import { ARTIFACT_ROOT, assertReleaseMigrationLedger, readManifest } from './preflight-release.mjs';
import { rolloutWorkerVersions, soleWorkerVersion } from './rolling-worker-versions.mjs';
import { snapshotBuiltAssets } from './test-fixtures/compiled-browser.mjs';

export function selectSingleProductionBranch(mode) {
	if (mode === 'single:samarinda') return 'samarinda';
	if (mode === 'single:berau') return 'berau';
	throw Error(`Mode rilis produksi satu cabang tidak valid: ${mode}`);
}

async function main() {
	assert.equal(process.env.GITHUB_ACTIONS, 'true');
	assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
	assert.ok(process.env.RUNNER_TEMP && process.env.GITHUB_STEP_SUMMARY);
	const sha = process.env.RELEASE_COMMIT_SHA;
	assert.match(sha ?? '', /^[a-f0-9]{40}$/);
	const branch = selectSingleProductionBranch(process.env.BACKEND_MODE);
	const token = process.env.PRODUCTION_TARGET_TOKEN;
	assert.ok(token, `Token produksi ${branch} tidak tersedia`);
	const master = process.env.BRANCH_PRODUCTION_PREP_KEY;
	assert.ok(/^[a-f0-9]{64}$/.test(master ?? ''), 'Kunci produksi tidak valid');
	const derive = (purpose) => createHmac('sha256', master).update(purpose).digest('hex');
	const inventory = JSON.parse(process.env.BRANCH_STAGING_INVENTORY ?? '{}');
	const accountId = inventory?.backends?.[branch]?.accountId;
	assert.match(accountId ?? '', /^[a-f0-9]{32}$/);
	const liveConfig = await readFile('wrangler.pages.jsonc', 'utf8');
	const manifest = readManifest();
	assert.equal(manifest.commit_sha, sha);

	async function cloud(path, sql) {
		const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/${path}`, {
			method: sql ? 'POST' : 'GET',
			headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
			body: sql ? JSON.stringify({ sql }) : undefined,
			redirect: 'error',
			signal: AbortSignal.timeout(15_000)
		});
		const j = await r.json();
		if (!r.ok || !j.success)
			throw Error(
				`${branch}: Cloudflare HTTP ${r.status}; kode ${
					j.errors
						?.map(({ code }) => code)
						.filter(Number.isSafeInteger)
						.join(',') || '-'
				}`
			);
		return j.result;
	}

	async function assertGatewayOpen() {
		const r = await fetch(`${legacyProductionOrigin}/login`, {
			redirect: 'error',
			signal: AbortSignal.timeout(12_000)
		});
		await r.body?.cancel();
		assert.equal(r.status, 200);
		assert.equal(r.headers.get('x-zpos-gateway'), 'branch-open');
	}
	await assertGatewayOpen();

	// 1. Verify exact target D1 identity (staging + production) in target branch's own account.
	const stagingDbId = inventory.backends[branch].databaseId;
	const stagingDb = await cloud(`d1/database/${stagingDbId}`);
	assert.ok(
		stagingDb?.uuid === stagingDbId && stagingDb.name === `zpos-${branch}-staging`,
		`${branch}: identitas akun tidak terverifikasi`
	);
	const dbName = `zatiaraspos-${branch}`;
	const exactDbs = (await cloud(`d1/database?${new URLSearchParams({ name: dbName })}`)).filter(
		(entry) => entry.name === dbName
	);
	assert.equal(exactDbs.length, 1, `${branch}: D1 tujuan harus unik`);
	const destination = { name: dbName, id: exactDbs[0].uuid };

	// 2. Verify target D1 migration ledger (must include 0056) and closed shift state.
	const [migResult] = await cloud(
		`d1/database/${destination.id}/query`,
		'SELECT name FROM d1_migrations ORDER BY id'
	);
	assert.ok(migResult.success);
	assertReleaseMigrationLedger(
		manifest,
		migResult.results?.map((row) => row.name),
		branch
	);
	const [stateResult] = await cloud(
		`d1/database/${destination.id}/query`,
		`SELECT (SELECT count(*) FROM profil WHERE cabang_id='${branch}') AS profiles,
		  (SELECT count(*) FROM sesi_toko WHERE cabang_id='${branch}' AND is_active=1) AS shifts,
		  (SELECT count(*) FROM kiosk_shift_cutover WHERE cabang_id='${branch}') AS managed`
	);
	const stateRow = stateResult.results?.[0];
	assert.ok(
		stateResult.success &&
			stateRow?.profiles > 0 &&
			stateRow.shifts === 0 &&
			stateRow.managed === 1,
		`${branch}: shift aktif atau kondisi D1 tidak sesuai rilis satu cabang`
	);

	// 3. Build single-branch config and verify live Worker bindings/vars match invariants.
	const dir = await mkdtemp(join(process.env.RUNNER_TEMP, `prod-single-${branch}-`));
	try {
		const publicAssets = join(dir, 'assets');
		const { origin, worker } = buildSingleProductionBackendConfig({
			inventory,
			branch,
			destination,
			main: resolve('staging/branch-account-worker.mjs'),
			publicAssets,
			liveConfig
		});
		const settings = await cloud(`workers/scripts/${worker.name}/settings`);
		const bindings = settings.bindings ?? [];
		const vars = new Map(
			bindings.filter((b) => b.type === 'plain_text').map((b) => [b.name, b.text])
		);
		for (const [k, v] of Object.entries(worker.vars)) assert.equal(vars.get(k), v);
		const [dbBinding] = worker.d1_databases;
		assert.deepEqual(
			bindings.filter((b) => b.type === 'd1').map((b) => [b.name, b.id]),
			[[dbBinding.binding, dbBinding.database_id]]
		);
		assert.deepEqual(
			bindings
				.filter((b) => b.type === 'durable_object_namespace')
				.map((b) => [b.name, b.class_name])
				.sort(),
			worker.durable_objects.bindings.map((b) => [b.name, b.class_name]).sort()
		);
		assert.deepEqual(
			bindings.filter((b) => b.type === 'service').map((b) => [b.name, b.service]),
			(worker.services ?? []).map((b) => [b.binding, b.service])
		);
		assert.ok(!bindings.some((b) => b.type === 'r2_bucket'));

		// 4. Verify single-branch coordinator readiness (shift closed + empty queue).
		const relayHeaders = {
			'x-zatiaras-relay-key': derive(`candidate-relay:${branch}`),
			'x-zatiaras-relay-branch': branch
		};
		const probeBefore = await fetch(`${origin}/internal/cutover/connection`, {
			headers: relayHeaders,
			redirect: 'error',
			signal: AbortSignal.timeout(15_000)
		});
		await probeBefore.body?.cancel();
		assert.ok(
			probeBefore.status === 204 &&
				probeBefore.headers.get('cache-control') === 'no-store' &&
				probeBefore.headers.get('x-zpos-operational-ready') === 'yes' &&
				probeBefore.headers.get('x-zpos-coordinator-shift') === 'closed',
			`${branch}: koordinator tidak siap (shift harus tertutup & antrean nol)`
		);

		// 5. Verify EVERY candidate immutable asset ALREADY exists with matching SHA-256 on live Pages.
		const assets = Object.entries(manifest.files).filter(([p]) => p.startsWith('_app/immutable/'));
		const nextEntry = applicationEntrypoint(manifest.files);
		for (let i = 0; i < assets.length; i += 8)
			await Promise.all(
				assets.slice(i, i + 8).map(async ([path, hash]) => {
					const r = await fetch(`${legacyProductionOrigin}/${path}`, {
						redirect: 'error',
						signal: AbortSignal.timeout(12_000)
					});
					assert.ok(
						r.ok,
						`Aset kandidat belum tersedia di Pages publik: ${path} (HTTP ${r.status})`
					);
					assert.equal(
						immutableAssetHash(await r.arrayBuffer()),
						hash,
						`Hash aset Pages publik berbeda: ${path}`
					);
				})
			);

		// 6. Upload and promote ONLY the selected branch Worker with automatic rollback on failure.
		const active = async () =>
			soleWorkerVersion(await cloud(`workers/scripts/${worker.name}/deployments`));
		const before = await active();
		await appendFile(
			process.env.GITHUB_STEP_SUMMARY,
			`- ${worker.name}: versi rollback \`${before}\` (Worker saja; jangan pulihkan D1).\n`
		);
		await snapshotBuiltAssets(resolve(ARTIFACT_ROOT), publicAssets);
		const configPath = join(dir, 'wrangler.json');
		await writeFile(configPath, JSON.stringify(worker), { flag: 'wx', mode: 0o600 });
		const next = await uploadWorkerVersion(worker.name, configPath, token, sha);
		await appendFile(
			process.env.GITHUB_STEP_SUMMARY,
			`- ${worker.name}: versi kandidat \`${next}\` (SHA \`${sha.slice(0, 8)}\`).\n`
		);

		async function verifyWithRetry(url, expected, headers, check) {
			let status;
			for (const delay of [0, 2000, 4000, 8000, 16000]) {
				if (delay) await sleep(delay);
				const r = await fetch(url, {
					headers,
					redirect: 'manual',
					signal: AbortSignal.timeout(12_000)
				});
				status = r.status;
				const ok = status === expected && (check ? await check(r) : true);
				if (!r.bodyUsed) await r.body?.cancel();
				if (ok) return;
			}
			throw Error(`${branch}: verifikasi gagal (HTTP ${status}, diharapkan ${expected})`);
		}

		await rolloutWorkerVersions([{ branch, before, next }], {
			active,
			promote: async (_target, to) => {
				if (to === next) await assertGatewayOpen();
				await deployWorkerVersion(worker.name, configPath, token, {
					from: to === next ? before : next,
					to,
					active
				});
			},
			verify: async (_target, version) => {
				await verifyWithRetry(`${origin}/login`, 401);
				await verifyWithRetry(`${origin}/login`, 200, relayHeaders, async (r) => {
					const html = await r.text();
					return (
						/Masuk untuk memulai sesi kasir/.test(html) &&
						(version !== next || immutablePageAssets(html).includes(nextEntry))
					);
				});
				await verifyWithRetry(
					`${origin}/internal/cutover/connection`,
					204,
					relayHeaders,
					(r) =>
						r.headers.get('x-zpos-operational-ready') === 'yes' &&
						r.headers.get('x-zpos-coordinator-shift') === 'closed'
				);
				// Public Pages -> target Worker probe (does not mutate production data).
				const csrfRes = await fetch(`${legacyProductionOrigin}/api/csrf`, {
					redirect: 'error',
					signal: AbortSignal.timeout(12_000)
				});
				assert.equal(csrfRes.status, 200);
				const { token: csrf } = await csrfRes.json();
				assert.equal(typeof csrf, 'string');
				const loginRes = await fetch(`${legacyProductionOrigin}/api/veriflogin`, {
					method: 'POST',
					redirect: 'error',
					signal: AbortSignal.timeout(12_000),
					headers: {
						origin: legacyProductionOrigin,
						'content-type': 'application/json',
						'x-csrf-token': csrf,
						cookie: csrfRes.headers
							.getSetCookie()
							.map((c) => c.split(';')[0])
							.join('; ')
					},
					body: JSON.stringify({
						branch,
						username: `smoke-${randomUUID()}`,
						password: 'invalid'
					})
				});
				assert.equal(loginRes.status, 401);
				assert.equal((await loginRes.json()).code, 'INVALID_CREDENTIALS');
			}
		});
		console.log(
			`${branch}: produksi ${worker.name} ${before} -> ${next}; Pages dan cabang lain tidak diubah.`
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
