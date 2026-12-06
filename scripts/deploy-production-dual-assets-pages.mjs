// Publish dual-asset production Pages: keeps the live baseline gateway/shell + ALL baseline
// immutable assets, and merges ALL verified candidate immutable assets so single-branch Worker
// upgrades can proceed without modifying Balikpapan or breaking its open shifts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { appendFile, copyFile, cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
	buildProductionPagesGatewayConfig,
	legacyProductionOrigin
} from './branch-production-candidate-config.mjs';
import { bundleProductionPages } from './bundle-production-pages.mjs';
import { wranglerPages } from './deploy-branch-worker-cli.mjs';
import {
	applicationEntrypoint,
	immutablePageAssets,
	mergeVerifiedImmutableAssets,
	waitForPublicPagesAssets
} from './pages-release-assets.mjs';
import {
	ARTIFACT_ROOT,
	MANIFEST_PATH,
	MANIFEST_SCHEMA,
	RUNTIME_ROOTS,
	readManifest
} from './preflight-release.mjs';
import { snapshotBuiltAssets, verifyBuiltSnapshot } from './test-fixtures/compiled-browser.mjs';

const verifyOnly = process.argv.includes('--verify-only');
const shaRegex = /^[a-f0-9]{40}$/;
const uuidRegex = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
assert.ok(process.env.RUNNER_TEMP);
const sha = process.env.RELEASE_COMMIT_SHA;
const previousSha = process.env.ZPOS_ROLLING_PREVIOUS_SHA;
assert.match(sha ?? '', shaRegex);
assert.match(previousSha ?? '', shaRegex);
assert.notEqual(sha, previousSha);

function git(args, reason) {
	const result = spawnSync('git', ['-c', 'core.longpaths=true', ...args], {
		encoding: 'utf8',
		timeout: 45_000
	});
	if (result.error) throw result.error;
	assert.equal(result.status, 0, reason);
}

async function prepareBaselineCheckout() {
	const artifact = join(process.env.RUNNER_TEMP, 'zpos-rolling-previous-release');
	const before = readManifest(join(artifact, MANIFEST_PATH));
	const next = readManifest();
	for (const [manifest, expected] of [
		[before, previousSha],
		[next, sha]
	]) {
		assert.equal(manifest.schema, MANIFEST_SCHEMA);
		assert.equal(manifest.commit_sha, expected);
		assert.equal(manifest.artifact_root, ARTIFACT_ROOT);
	}
	assert.deepEqual(
		before.config_checksums,
		next.config_checksums,
		'Dual-asset Pages tidak boleh mengubah konfigurasi Wrangler'
	);
	git(['merge-base', '--is-ancestor', previousSha, sha], 'Baseline bukan leluhur kandidat');
	git(
		[
			'diff',
			'--quiet',
			previousSha,
			sha,
			'--',
			'pnpm-lock.yaml',
			'pnpm-workspace.yaml',
			'wrangler.jsonc',
			'wrangler.pages.jsonc',
			'wrangler.realtime.jsonc',
			'staging/branch-account-pages.mjs'
		],
		'Gateway Pages atau konfigurasi berubah; tidak boleh dual-asset tanpa tinjauan khusus'
	);
	const workDir = await mkdtemp(resolve('.svelte-kit', 'zpos-dual-pages-'));
	const checkout = join(workDir, 'previous');
	let registered = false;
	const clean = async () => {
		if (registered)
			git(['worktree', 'remove', '--force', checkout], 'Worktree baseline gagal dibersihkan');
		await rm(workDir, { recursive: true, force: true });
	};
	try {
		git(['worktree', 'add', '--detach', checkout, previousSha], 'Checkout baseline gagal');
		registered = true;
		await cp(join(artifact, MANIFEST_PATH), join(checkout, MANIFEST_PATH), {
			force: false,
			errorOnExist: true
		});
		for (const [path, hashes] of [
			[ARTIFACT_ROOT, before.files],
			...RUNTIME_ROOTS.map((root) => [root, before.runtime_files[root]])
		]) {
			await verifyBuiltSnapshot(join(artifact, path), hashes);
			await cp(join(artifact, path), join(checkout, path), {
				recursive: true,
				force: false,
				errorOnExist: true
			});
			await verifyBuiltSnapshot(join(checkout, path), hashes);
		}
		return { before, next, checkout, clean };
	} catch (cause) {
		await clean();
		throw cause;
	}
}

const baseline = await prepareBaselineCheckout();
const dir = await mkdtemp(join(process.env.RUNNER_TEMP, 'zpos-dual-assets-'));
try {
	const publicDir = join(dir, 'public');
	const baselineSource = resolve(baseline.checkout, ARTIFACT_ROOT);
	await snapshotBuiltAssets(baselineSource, publicDir);
	const mergedCandidateAssets = await mergeVerifiedImmutableAssets(
		resolve(ARTIFACT_ROOT),
		publicDir,
		baseline.next.files
	);
	const compatibility = JSON.parse(await readFile('wrangler.pages.jsonc', 'utf8'));
	const bundle = await bundleProductionPages({
		checkout: baseline.checkout,
		dir: join(dir, 'wrapper'),
		compatibility,
		sync: true
	});
	if (verifyOnly) {
		console.log(
			`Dry-run dual-asset Pages lulus: baseline ${previousSha.slice(0, 8)} + ${mergedCandidateAssets.size} aset immutable kandidat ${sha.slice(0, 8)} tanpa bentrok.`
		);
		process.exit(0);
	}

	assert.ok(process.env.GITHUB_STEP_SUMMARY);
	const master = process.env.BRANCH_PRODUCTION_PREP_KEY;
	assert.ok(/^[a-f0-9]{64}$/.test(master ?? ''), 'Kunci persiapan produksi tidak valid');
	const derive = (purpose) => createHmac('sha256', master).update(purpose).digest('hex');
	const token = process.env.BRANCH_CF_TOKEN_SAMARINDA;
	assert.ok(token, 'Token akun Pages tidak tersedia');
	const inventory = JSON.parse(process.env.BRANCH_STAGING_INVENTORY ?? '{}');
	const gateway = buildProductionPagesGatewayConfig({ inventory, publicAssets: publicDir });
	assert.match(gateway.account_id, /^[a-f0-9]{26}f4ce43$/);
	const projectName = 'zatiaraspos';
	const attempt = `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
	assert.match(attempt, /^\d{1,16}-\d{1,4}$/);
	const marker = `zpos-dual-assets ${attempt}`;

	async function cfPages(path, method = 'GET') {
		const r = await fetch(
			`https://api.cloudflare.com/client/v4/accounts/${gateway.account_id}/${path}`,
			{
				method,
				headers: { authorization: `Bearer ${token}` },
				redirect: 'error',
				signal: AbortSignal.timeout(12_000)
			}
		);
		const j = await r.json();
		if (!r.ok || !j.success) throw Error(`Cloudflare Pages HTTP ${r.status}`);
		return j.result;
	}
	async function canonical() {
		const project = await cfPages(`pages/projects/${projectName}`);
		assert.equal(project.name, projectName);
		assert.equal(project.subdomain, new URL(legacyProductionOrigin).hostname);
		assert.equal(project.production_branch, 'main');
		const dep = project.canonical_deployment;
		assert.match(dep?.id ?? '', uuidRegex);
		assert.equal(dep.environment, 'production');
		assert.equal(dep.deployment_trigger?.metadata?.branch, 'main');
		return dep;
	}
	function fetchOrigin(path, init, origin = legacyProductionOrigin) {
		return fetch(new URL(path, origin), {
			...init,
			redirect: 'manual',
			signal: AbortSignal.timeout(12_000)
		});
	}
	async function verifyOpen() {
		const r = await fetchOrigin('/login');
		const ok =
			r.status === 200 &&
			r.headers.get('x-zpos-gateway') === 'branch-open' &&
			(r.headers.get('content-type') ?? '').startsWith('text/html') &&
			/Masuk untuk memulai sesi kasir/.test(await r.text());
		if (!r.bodyUsed) await r.body?.cancel();
		return ok;
	}

	const beforeDep = await canonical();
	assert.equal(
		beforeDep.deployment_trigger?.metadata?.commit_hash,
		previousSha,
		'Pages produksi aktif tidak cocok dengan SHA baseline'
	);
	assert.ok(await verifyOpen(), 'Gateway publik produksi harus dalam mode branch-open');

	// Read-only probe of all 3 live production Workers (allows open shifts so Balikpapan stays open).
	const requiredAssets = new Map(mergedCandidateAssets);
	const previousEntry = applicationEntrypoint(baseline.before.files);
	for (const [branch, origin] of Object.entries(gateway.backendOrigins)) {
		const relayHeaders = {
			'x-zatiaras-relay-key': derive(`candidate-relay:${branch}`),
			'x-zatiaras-relay-branch': branch
		};
		const probe = await fetchOrigin(
			'/internal/release/readiness',
			{ headers: relayHeaders },
			origin
		);
		await probe.body?.cancel();
		assert.equal(probe.status, 204, `${branch}: probe readiness gagal`);
		assert.equal(probe.headers.get('x-zpos-live-refresh-ready'), 'yes');
		const state = probe.headers.get('x-zpos-coordinator-shift');
		assert.ok(state === 'closed' || state === 'open', `${branch}: status shift tidak valid`);
		const login = await fetchOrigin('/login', { headers: relayHeaders }, origin);
		assert.equal(login.status, 200, `${branch}: login relay gagal`);
		const links = immutablePageAssets(await login.text());
		assert.ok(links.includes(previousEntry), `${branch}: Worker tidak memakai entry baseline`);
		for (const link of links) {
			const hash = baseline.before.files[link.slice(1)];
			assert.match(hash ?? '', /^[a-f0-9]{64}$/);
			requiredAssets.set(link, hash);
		}
	}

	const routes = JSON.parse(await readFile(join(baselineSource, '_routes.json'), 'utf8'));
	assert.ok(routes.include.includes('/*'));
	for (const file of ['_routes.json', '_headers', '_redirects']) {
		const from = join(baselineSource, file);
		const entry = await stat(from).catch((err) => {
			if (err.code !== 'ENOENT') throw err;
		});
		if (entry?.isFile()) await copyFile(from, join(publicDir, file));
	}
	await copyFile(bundle, join(publicDir, '_worker.js'));
	await writeFile(
		join(dir, 'wrangler.jsonc'),
		JSON.stringify({
			name: projectName,
			pages_build_output_dir: 'public',
			compatibility_date: gateway.compatibility_date,
			compatibility_flags: gateway.compatibility_flags,
			vars: gateway.vars,
			services: [{ binding: 'BRANCH_LOCAL_BACKEND', service: gateway.localBackendService }],
			d1_databases: [],
			r2_buckets: [],
			durable_objects: { bindings: [] }
		}),
		{ flag: 'wx', mode: 0o600 }
	);
	await appendFile(
		process.env.GITHUB_STEP_SUMMARY,
		`Pages dual-assets rollback reference: \`${beforeDep.id}\`\n`
	);
	assert.equal((await canonical()).id, beforeDep.id, 'Pages berubah sebelum upload');
	let uploadAttempted = false;
	try {
		uploadAttempted = true;
		wranglerPages(projectName, dir, token, gateway.account_id, [
			'deploy',
			'public',
			'--project-name',
			projectName,
			'--branch',
			'main',
			'--commit-hash',
			previousSha,
			'--commit-message',
			marker
		]);
		let active;
		for (const delay of [0, 2000, 4000, 8000, 16000]) {
			if (delay) await sleep(delay);
			const candidate = await canonical();
			const meta = candidate.deployment_trigger?.metadata;
			if (
				candidate.id !== beforeDep.id &&
				meta?.commit_hash === previousSha &&
				meta?.commit_message === marker
			) {
				active = candidate;
				break;
			}
		}
		assert.ok(active, 'Deployment Pages dual-assets belum terkonfirmasi');
		await waitForPublicPagesAssets(
			fetchOrigin,
			requiredAssets,
			async () => (await canonical()).id === active.id,
			{ expectedLoginEntry: previousEntry }
		);
		const csrf = await fetchOrigin('/api/csrf');
		assert.equal(csrf.status, 200);
		assert.ok(typeof (await csrf.json())?.token === 'string');
		await appendFile(
			process.env.GITHUB_STEP_SUMMARY,
			`Pages dual-assets active: \`${active.id}\` (baseline \`${previousSha.slice(0, 8)}\` + candidate \`${sha.slice(0, 8)}\`, ${requiredAssets.size} aset terverifikasi)\n`
		);
		console.log(
			`Pages dual-assets aktif (${active.id}): ${requiredAssets.size} aset baseline+kandidat terverifikasi; Worker tidak disentuh.`
		);
	} catch (failure) {
		if (uploadAttempted) {
			try {
				const active = await canonical();
				if (active.id !== beforeDep.id) {
					const meta = active.deployment_trigger?.metadata;
					assert.ok(meta?.commit_hash === previousSha && meta?.commit_message === marker);
					await cfPages(
						`pages/projects/${projectName}/deployments/${beforeDep.id}/rollback`,
						'POST'
					);
				}
			} catch (rollbackError) {
				throw new AggregateError([failure, rollbackError], 'Rollback Pages gagal', {
					cause: rollbackError
				});
			}
		}
		throw failure;
	}
} finally {
	try {
		await baseline.clean();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
