import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { appendFile, copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildBranchStagingConfigs } from './branch-account-staging-config.mjs';
import {
	buildBranchProductionCandidateConfigs,
	legacyProductionOrigin
} from './branch-production-candidate-config.mjs';
import { wranglerPages } from './deploy-branch-worker-cli.mjs';
import { bundleProductionPages } from './bundle-production-pages.mjs';
import { snapshotBuiltAssets } from './test-fixtures/compiled-browser.mjs';
import {
	immutableAssetHash,
	immutablePageAssets,
	mergeVerifiedImmutableAssets,
	waitForPublicPagesAssets
} from './pages-release-assets.mjs';
import { ARTIFACT_ROOT } from './preflight-release.mjs';
import {
	CONNECTION_PATH,
	createPagesCloudClient,
	fetchPagesOrigin,
	LIVE_PATH,
	readRollingPhase,
	verifyDeployedPagesGateway,
	verifyPagesGate,
	waitPagesGate
} from './deploy-production-branch-pages-helpers.mjs';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
assert.ok(process.env.RUNNER_TEMP && process.env.GITHUB_STEP_SUMMARY);
const sha = process.env.RELEASE_COMMIT_SHA;
assert.match(sha ?? '', /^[a-f0-9]{40}$/);
const master = process.env.BRANCH_PRODUCTION_PREP_KEY;
assert.ok(/^[a-f0-9]{64}$/.test(master ?? ''), 'Kunci persiapan produksi tidak valid');
const derive = (purpose) => createHmac('sha256', master).update(purpose).digest('hex');
const inventory = JSON.parse(process.env.BRANCH_STAGING_INVENTORY ?? '{}');
const staging = buildBranchStagingConfigs({
	...inventory,
	main: 'unused',
	publicAssets: 'unused',
	storageMain: 'unused'
});
const branches = Object.keys(staging.backends);
const account = staging.gateway.account_id;
assert.equal(account, staging.backends.samarinda.account_id);
assert.match(account, /^[a-f0-9]{26}f4ce43$/);
const token = process.env.BRANCH_CF_TOKEN_SAMARINDA;
assert.ok(token);
const name = 'zatiaraspos';
const probeKey = derive(`candidate-pages-probe:${sha}`);
const rollingPhase =
	process.argv[2] === '--prepare-rolling'
		? 'prepare'
		: process.argv[2] === '--finish-rolling'
			? 'finish'
			: null;
const refreshAssets = rollingPhase !== null || process.argv.includes('--refresh-assets');
const openPublic = process.argv.includes('--open-public');
if (refreshAssets)
	assert.deepEqual(process.argv.slice(2), [
		rollingPhase ? `--${rollingPhase}-rolling` : '--refresh-assets'
	]);
if (openPublic)
	assert.equal(process.env.BRANCH_PUBLIC_OPEN_ACK, 'ACTIVATION_STOCK_CUTOFF_CONFIRMED');
const serveOpen = openPublic || refreshAssets;
const previousGate = refreshAssets ? 'open' : openPublic ? 'new' : 'legacy';
const backendOrigins = new Map();
const rolling = await readRollingPhase({ rollingPhase, sha });
const checkout = rolling?.phase === 'prepare' ? rolling.checkout : process.cwd();
const deploySha = rolling?.phase === 'prepare' ? rolling.previous : sha;
const matchesRelease = (deployment) => {
	const metadata = deployment.deployment_trigger?.metadata;
	return (
		metadata?.commit_hash === deploySha && (!rolling || metadata.commit_message === rolling.marker)
	);
};

const { cloud, canonical } = createPagesCloudClient({ staging, name });
const waitGate = (kind, expectedId) => waitPagesGate({ kind, expectedId, canonical });

const before = await canonical();
if (rolling) {
	assert.equal(
		before.deployment_trigger.metadata.commit_hash,
		rolling.previous,
		'Pages aktif tidak cocok dengan baseline'
	);
	const message = before.deployment_trigger.metadata.commit_message;
	if (rolling.phase === 'prepare') {
		assert.ok(
			!message?.startsWith('zpos-rolling-'),
			'Pages masih menyimpan dua versi dari rilis rolling; gunakan jalur shift tertutup'
		);
	} else {
		assert.equal(
			before.id,
			rolling.preparation.id,
			'Pages bukan deployment persiapan yang terverifikasi'
		);
		assert.equal(message, `zpos-rolling-prepare ${rolling.attempt}`);
	}
}
assert.ok(await verifyPagesGate(previousGate), 'URL wajib berada dalam tahap jeda yang sesuai');
const destinations = {};
for (const branch of branches) {
	const dbName = `zatiaraspos-${branch}`;
	const matches = (
		await cloud(branch, `d1/database?${new URLSearchParams({ name: dbName })}`)
	).filter((db) => db.name === dbName);
	assert.equal(matches.length, 1, `${branch}: D1 tujuan tidak unik`);
	destinations[branch] = { name: dbName, id: matches[0].uuid };
}
const dir = await mkdtemp(join(process.env.RUNNER_TEMP, 'zpos-pages-paused-'));
let uploadAttempted = false;
let observedUpload = false;
let priorLoginHashes;
try {
	const publicDir = join(dir, 'public');
	const source = resolve(checkout, ARTIFACT_ROOT);
	const { gateway, backends } = buildBranchProductionCandidateConfigs({
		inventory,
		destinations,
		main: 'unused',
		publicAssets: publicDir,
		liveConfig: await readFile('wrangler.pages.jsonc', 'utf8'),
		connectPaused: true
	});
	const relays = Object.fromEntries(
		branches.map((branch) => [branch, derive(`candidate-relay:${branch}`)])
	);
	const requiredAssets = new Set();
	const loginEntry = rolling?.phase === 'prepare' ? rolling.previousEntry : rolling?.nextEntry;
	for (const branch of branches) {
		const origin = gateway.vars[`BRANCH_ORIGIN_${branch.toUpperCase()}`];
		backendOrigins.set(branch, origin);
		const response = await fetchPagesOrigin(
			rolling ? LIVE_PATH : CONNECTION_PATH,
			{
				headers: { 'x-zatiaras-relay-key': relays[branch], 'x-zatiaras-relay-branch': branch }
			},
			origin
		);
		await response.body?.cancel();
		assert.equal(response.status, 204, `${branch}: probe backend belum terverifikasi`);
		if (serveOpen) {
			assert.equal(
				response.headers.get(rolling ? 'x-zpos-live-refresh-ready' : 'x-zpos-operational-ready'),
				'yes'
			);
			const state = response.headers.get('x-zpos-coordinator-shift');
			assert.ok(
				state === 'closed' || (rolling && state === 'open'),
				`${branch}: status shift tidak terverifikasi`
			);
			const login = await fetchPagesOrigin(
				'/login',
				{
					headers: {
						'x-zatiaras-relay-key': relays[branch],
						'x-zatiaras-relay-branch': branch
					}
				},
				origin
			);
			assert.equal(login.status, 200, `${branch}: backend belum siap melayani relay`);
			const html = await login.text();
			assert.ok(/Masuk untuk memulai sesi kasir/.test(html));
			const assets = immutablePageAssets(html);
			if (loginEntry)
				assert.ok(
					assets.includes(loginEntry),
					`${branch}: Worker belum memakai versi yang diminta`
				);
			for (const asset of assets) requiredAssets.add(asset);
		}
	}
	await snapshotBuiltAssets(source, publicDir);
	if (rolling) {
		const other = rolling.phase === 'prepare' ? rolling.next : rolling.before;
		const otherRoot =
			rolling.phase === 'prepare' ? resolve(ARTIFACT_ROOT) : join(rolling.checkout, ARTIFACT_ROOT);
		await mergeVerifiedImmutableAssets(otherRoot, publicDir, other.files);
		const previousLinks = rolling.preparation?.previousLogin ?? [...requiredAssets];
		priorLoginHashes = new Map(
			previousLinks.map((path) => {
				const hash = rolling.before.files[path.slice(1)];
				assert.match(hash ?? '', /^[a-f0-9]{64}$/);
				return [path, hash];
			})
		);
		for (const path of previousLinks) requiredAssets.add(path);
		for (const manifest of [rolling.before, rolling.next])
			for (const file of Object.keys(manifest.files))
				if (file.startsWith('_app/immutable/entry/')) requiredAssets.add(`/${file}`);
	}
	const assetHashes = new Map();
	for (const asset of requiredAssets) {
		const bytes = await readFile(join(publicDir, asset.slice(1))).catch(() => {
			throw Error(
				`Artefak Pages tidak memuat aset dari backend: ${asset}. Jangan deploy versi campuran.`
			);
		});
		assetHashes.set(asset, immutableAssetHash(bytes));
	}
	const routes = JSON.parse(await readFile(join(source, '_routes.json'), 'utf8'));
	assert.ok(routes.include.includes('/*'));
	for (const path of ['/login', '/api/veriflogin', CONNECTION_PATH, LIVE_PATH]) {
		assert.ok(
			!routes.exclude.some((rule) =>
				rule.endsWith('*') ? path.startsWith(rule.slice(0, -1)) : path === rule
			)
		);
	}
	for (const file of ['_routes.json', '_headers', '_redirects']) {
		const from = join(source, file);
		const entry = await stat(from).catch((err) => {
			if (err.code !== 'ENOENT') throw err;
		});
		if (entry?.isFile()) await copyFile(from, join(publicDir, file));
	}
	const bundle = await bundleProductionPages({
		checkout,
		dir,
		compatibility: gateway,
		sync: rolling?.phase === 'prepare'
	});
	await copyFile(bundle, join(publicDir, '_worker.js'));
	await writeFile(
		join(dir, 'wrangler.jsonc'),
		JSON.stringify({
			name,
			pages_build_output_dir: 'public',
			compatibility_date: gateway.compatibility_date,
			compatibility_flags: gateway.compatibility_flags,
			vars: {
				...gateway.vars,
				BRANCH_PUBLIC_ORIGIN: legacyProductionOrigin,
				...(serveOpen ? { BRANCH_PRODUCTION_CANDIDATE: 'no', BRANCH_CUTOVER_STATE: 'open' } : {})
			},
			services: [{ binding: 'BRANCH_LOCAL_BACKEND', service: backends.samarinda.name }],
			d1_databases: [],
			r2_buckets: [],
			durable_objects: { bindings: [] }
		}),
		{ flag: 'wx', mode: 0o600 }
	);
	await appendFile(
		process.env.GITHUB_STEP_SUMMARY,
		`Pages maintenance rollback reference: \`${before.id}\`\n`
	);
	assert.equal((await canonical()).id, before.id, 'Pages berubah sejak pemeriksaan awal');
	if (!refreshAssets)
		wranglerPages(
			name,
			dir,
			token,
			account,
			['secret', 'bulk', '--project-name', name],
			JSON.stringify({
				BRANCH_ROUTE_SECRET: derive('production-pages-route'),
				BRANCH_GATEWAY_PROBE_SECRET: probeKey,
				...Object.fromEntries(
					branches.map((branch) => [`BRANCH_RELAY_${branch.toUpperCase()}`, relays[branch]])
				)
			})
		);
	assert.equal((await canonical()).id, before.id, 'Pages berubah sebelum upload');
	assert.ok(await verifyPagesGate(previousGate), 'Jeda berubah sebelum upload');
	uploadAttempted = true;
	wranglerPages(name, dir, token, account, [
		'deploy',
		'public',
		'--project-name',
		name,
		'--branch',
		'main',
		'--commit-hash',
		deploySha,
		...(rolling ? ['--commit-message', rolling.marker] : [])
	]);
	let active;
	for (const delay of [0, 2000, 4000, 8000, 16000]) {
		if (delay) await sleep(delay);
		const candidate = await canonical();
		if (candidate.id !== before.id && matchesRelease(candidate)) {
			active = candidate;
			break;
		}
	}
	assert.ok(active, 'Deployment Pages baru belum terkonfirmasi');
	observedUpload = true;
	await waitGate(serveOpen ? 'open' : 'new', active.id);
	await verifyDeployedPagesGateway({
		serveOpen,
		assetHashes,
		canonical,
		activeId: active.id,
		loginEntry,
		probeKey,
		branches
	});
	assert.equal((await canonical()).id, active.id, 'Deployment Pages berubah selama probe');
	if (rolling?.phase === 'prepare') {
		await writeFile(
			rolling.state,
			JSON.stringify({
				id: active.id,
				previous: rolling.previous,
				candidate: sha,
				attempt: rolling.attempt,
				previousLogin: [...priorLoginHashes.keys()]
			}),
			{ flag: 'wx', mode: 0o600 }
		);
	}
	await appendFile(
		process.env.GITHUB_STEP_SUMMARY,
		`Pages branch gateway (${serveOpen ? 'open' : 'paused'}): \`${active.id}\`\n`
	);
} catch (failure) {
	if (uploadAttempted) {
		try {
			const active = await canonical();
			if (active.id !== before.id) {
				assert.ok(matchesRelease(active), 'Menolak rollback deployment lain');
				await cloud(
					'samarinda',
					`pages/projects/${name}/deployments/${before.id}/rollback`,
					'POST'
				);
			} else if (rolling && !observedUpload) {
				throw new Error(
					'Hasil upload rolling belum pasti; jangan mengulang sebelum deployment diperiksa',
					{ cause: failure }
				);
			}
			await waitGate(previousGate, before.id);
			if (rolling) {
				const hashes = new Map(priorLoginHashes);
				if (rolling.phase === 'finish') {
					for (const manifest of [rolling.before, rolling.next])
						for (const [path, hash] of Object.entries(manifest.files))
							if (path.startsWith('_app/immutable/entry/')) hashes.set(`/${path}`, hash);
				}
				await waitForPublicPagesAssets(
					fetchPagesOrigin,
					hashes,
					async () => (await canonical()).id === before.id,
					{ expectedLoginEntry: rolling.previousEntry }
				);
			}
			console.log(
				refreshAssets
					? 'Pages kembali ke versi open sebelumnya; backend dan D1 tidak diubah.'
					: openPublic
						? 'Pages kembali dijeda pada gateway cabang. Pertahankan otoritas D1/DO baru; jangan buka jalur lama.'
						: 'Pages kembali ke deployment pemeliharaan lama; backend tetap tertutup.'
			);
		} catch (rollbackError) {
			throw new AggregateError(
				[failure, rollbackError],
				'Periksa rute Pages sebelum mengulang atau membuka layanan',
				{ cause: rollbackError }
			);
		}
	}
	throw failure;
} finally {
	await rm(dir, { recursive: true, force: true });
}

// Run after route verification and outside rollback: maintenance cannot make valid sales unsafe.
if (openPublic) {
	const failed = [];
	for (const [branch, origin] of backendOrigins) {
		try {
			const result = await fetchPagesOrigin(
				'/internal/maintenance/start',
				{
					method: 'POST',
					headers: { 'x-maintenance-secret': derive(`production-maintenance:${branch}`) }
				},
				origin
			);
			await result.body?.cancel();
			if (result.status !== 204) throw new Error('Alarm belum terverifikasi');
			console.log(`${branch}: alarm maintenance aktif`);
		} catch {
			failed.push(branch);
		}
	}
	if (failed.length)
		throw new Error(
			`Kasir sudah dibuka; alarm maintenance belum terverifikasi: ${failed.join(', ')}`
		);
}
