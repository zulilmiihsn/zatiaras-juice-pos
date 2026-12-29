import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildBranchStagingConfigs } from './branch-account-staging-config.mjs';
import {
	buildBranchProductionCandidateConfigs,
	legacyProductionOrigin,
	productionStorageName
} from './branch-production-candidate-config.mjs';
import { snapshotBuiltAssets } from './test-fixtures/compiled-browser.mjs';
import { deployWorkerVersion, uploadWorkerVersion, wrangler } from './deploy-branch-worker-cli.mjs';
import { checkActiveBranchBackupReadiness } from './check-active-branch-backup-readiness.mjs';
import { rolloutWorkerVersions, soleWorkerVersion } from './rolling-worker-versions.mjs';
import { prepareRollingBaseline } from './production-rolling-evidence.mjs';
import { assertReleaseMigrationLedger, MANIFEST_PATH, readManifest } from './preflight-release.mjs';
import { applicationEntrypoint, immutableAssetHash } from './pages-release-assets.mjs';
import {
	assertCandidateGatewayState,
	createCandidateCloudClient,
	verifyCandidateBranch,
	verifyExistingCandidateWorkers,
	verifyHttpStatus
} from './deploy-branch-production-candidate-checks.mjs';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
const master = process.env.BRANCH_PRODUCTION_PREP_KEY;
assert.ok(/^[a-f0-9]{64}$/.test(master ?? ''), 'Kunci kandidat produksi tidak tersedia');
const derive = (purpose) => createHmac('sha256', master).update(purpose).digest('hex');
const inventory = JSON.parse(process.env.BRANCH_STAGING_INVENTORY ?? '{}');
const activateClosed = process.argv.includes('--activate-closed');
const rolling = process.argv.includes('--rolling-live');
const refreshLive = rolling || process.argv.includes('--refresh-live');
const serveOperational = refreshLive || process.argv.includes('--serve-operational');
if (refreshLive) {
	assert.deepEqual(process.argv.slice(2), [rolling ? '--rolling-live' : '--refresh-live']);
	assert.ok(process.env.GITHUB_STEP_SUMMARY);
} else if (serveOperational) {
	assert.ok(!activateClosed);
	assert.equal(process.env.BRANCH_PUBLIC_OPEN_ACK, 'ACTIVATION_STOCK_CUTOFF_CONFIRMED');
}
if (activateClosed) {
	assert.equal(process.env.BRANCH_ACTIVATION_ACK, 'STOCK_AND_CUTOFF_CONFIRMED');
	assert.ok(process.env.GITHUB_STEP_SUMMARY);
	assert.match(process.env.RELEASE_COMMIT_SHA ?? '', /^[a-f0-9]{40}$/);
}
const activationKey = (branch) =>
	derive(`candidate-activation:${process.env.RELEASE_COMMIT_SHA}:${branch}`);
const prepareOperational =
	activateClosed || serveOperational || process.argv.includes('--prepare-operational');
const connectPaused = prepareOperational || process.argv.includes('--connect-paused');
const liveConfig = await readFile('wrangler.pages.jsonc', 'utf8');
const staging = buildBranchStagingConfigs({
	...inventory,
	main: 'unused',
	storageMain: 'unused',
	publicAssets: 'unused'
});
const branches = Object.keys(staging.backends);
const tokens = Object.fromEntries(
	branches.map((branch) => [branch, process.env[`BRANCH_CF_TOKEN_${branch.toUpperCase()}`]])
);
const cloud = createCandidateCloudClient({ staging, tokens });
const assertGatewayState = () =>
	assertCandidateGatewayState({ refreshLive, prepareOperational, branches, cloud, derive });

if (connectPaused) {
	await assertGatewayState();
	const storage = await cloud('samarinda', `workers/scripts/${productionStorageName}/settings`);
	assert.ok(
		storage.bindings?.some(
			({ type, name, text }) =>
				type === 'plain_text' &&
				name === 'STORAGE_PRODUCTION_READ_ONLY' &&
				text === (prepareOperational ? 'no' : 'yes')
		),
		'Relay produksi belum pada mode yang diperlukan'
	);
}
const destinations = {};
for (const branch of branches) {
	const [source] = staging.backends[branch].d1_databases;
	const stagingDb = await cloud(branch, `d1/database/${source.database_id}`);
	assert.ok(
		stagingDb?.uuid === source.database_id && stagingDb.name === `zpos-${branch}-staging`,
		`${branch}: identitas akun tidak terverifikasi`
	);
	const name = `zatiaraspos-${branch}`;
	const list = await cloud(branch, `d1/database?${new URLSearchParams({ name })}`);
	const exact = list.filter((entry) => entry.name === name);
	assert.equal(exact.length, 1, `${branch}: harus ada tepat satu tujuan`);
	destinations[branch] = { name, id: exact[0].uuid };
}

const temporary = await mkdtemp(join(tmpdir(), 'zpos-prod-candidate-'));
let baseline;
try {
	if (rolling) baseline = await prepareRollingBaseline();
	const publicAssets = join(temporary, 'assets');
	const config = buildBranchProductionCandidateConfigs({
		inventory,
		destinations,
		main: resolve('staging/branch-account-worker.mjs'),
		publicAssets,
		liveConfig,
		connectPaused,
		prepareOperational,
		serveOperational
	});
	for (const branch of branches) {
		const { id, name } = destinations[branch];
		const identity = await cloud(branch, `d1/database/${id}`);
		assert.ok(identity?.uuid === id && identity.name === name);
		const [result] = await cloud(
			branch,
			`d1/database/${id}/query`,
			connectPaused
				? `SELECT (SELECT count(*) FROM profil WHERE cabang_id='${branch}') AS profiles,
				  (SELECT count(*) FROM sesi_toko WHERE cabang_id='${branch}' AND is_active=1) AS shifts,
				  (SELECT count(*) FROM kiosk_shift_cutover WHERE cabang_id='${branch}') AS managed`
				: "SELECT count(*) n FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'"
		);
		const row = result.results?.[0];
		assert.ok(
			result.success &&
				(connectPaused
					? row?.profiles > 0 &&
						(row.shifts === 0 || (rolling && row.shifts === 1)) &&
						(serveOperational
							? row.managed === 1
							: row.managed === 0 || (activateClosed && row.managed === 1))
					: row?.n === 0),
			`${branch}: kondisi D1 tidak sesuai tahap kandidat`
		);
	}
	const workers = Object.entries(config.backends);
	if (!connectPaused) workers.push(['samarinda', config.gateway]);
	const activeVersion = async (branch, name) =>
		soleWorkerVersion(await cloud(branch, `workers/scripts/${name}/deployments`));
	const previousVersions = new Map();
	await verifyExistingCandidateWorkers({
		workers,
		connectPaused,
		refreshLive,
		rolling,
		prepareOperational,
		activateClosed,
		serveOperational,
		config,
		cloud,
		activeVersion,
		previousVersions
	});
	if (refreshLive && !rolling) {
		const readiness = await checkActiveBranchBackupReadiness(inventory, master);
		assert.ok(
			readiness.length === branches.length && readiness.every((x) => x.verified),
			'Shift tertutup dan antrean koordinator nol wajib terverifikasi pada semua cabang'
		);
	}
	if (refreshLive) {
		const artifact = readManifest();
		assert.equal(artifact.commit_sha, process.env.RELEASE_COMMIT_SHA);
		for (const branch of branches) {
			const [state] = await cloud(
				branch,
				`d1/database/${destinations[branch].id}/query`,
				'SELECT name FROM d1_migrations ORDER BY id'
			);
			assert.ok(state.success);
			assertReleaseMigrationLedger(
				artifact,
				state.results?.map((row) => row.name),
				branch
			);
			console.log(`${branch}: ledger cocok dengan artefak rilis (${state.results.at(-1).name})`);
		}
	}
	await snapshotBuiltAssets(resolve('.svelte-kit/cloudflare'), publicAssets);
	async function deploy(branch, worker, secrets) {
		const file = join(temporary, `${worker.name}.json`);
		await writeFile(file, JSON.stringify(worker), { flag: 'wx', mode: 0o600 });
		wrangler(worker.name, file, tokens[branch], ['deploy']);
		wrangler(worker.name, file, tokens[branch], ['secret', 'bulk'], JSON.stringify(secrets));
	}
	const verifyBranch = (branch, expectedEntry) =>
		verifyCandidateBranch({
			branch,
			expectedEntry,
			config,
			derive,
			serveOperational,
			connectPaused,
			rolling,
			prepareOperational,
			refreshLive
		});
	if (refreshLive) {
		const beforeEntry =
			baseline && applicationEntrypoint(readManifest(join(baseline.checkout, MANIFEST_PATH)).files);
		const nextFiles = baseline && readManifest().files;
		const nextEntry = nextFiles && applicationEntrypoint(nextFiles);
		function deployRollingPages(phase) {
			const result = spawnSync(
				process.execPath,
				['scripts/deploy-production-branch-pages.mjs', `--${phase}-rolling`],
				{
					stdio: 'inherit',
					env: { ...process.env, ZPOS_ROLLING_DIRECTORY: baseline.dir },
					timeout: 300_000
				}
			);
			if (result.error) throw result.error;
			assert.equal(result.status, 0, `Pages rolling ${phase} belum terverifikasi`);
		}
		if (rolling) for (const branch of branches) await verifyBranch(branch, beforeEntry);
		const plan = [];
		// Upload all versions first. A failed upload must not change any branch's traffic.
		for (const [branch, worker] of workers) {
			const file = join(temporary, `${worker.name}.json`);
			await writeFile(file, JSON.stringify(worker), { flag: 'wx', mode: 0o600 });
			const next = await uploadWorkerVersion(
				worker.name,
				file,
				tokens[branch],
				process.env.RELEASE_COMMIT_SHA
			);
			plan.push({ branch, name: worker.name, file, before: previousVersions.get(branch), next });
			await appendFile(
				process.env.GITHUB_STEP_SUMMARY,
				`- ${worker.name}: versi kandidat \`${next}\`.\n`
			);
		}
		let prepared;
		if (rolling) {
			deployRollingPages('prepare');
			prepared = JSON.parse(await readFile(join(baseline.dir, 'pages-prepared.json'), 'utf8'));
		}
		async function assertPreparedPages() {
			const project = await cloud('samarinda', 'pages/projects/zatiaraspos');
			assert.equal(
				project.canonical_deployment?.id,
				prepared.id,
				'Pages persiapan berubah sebelum Worker dialihkan'
			);
			const asset = await fetch(new URL(nextEntry, legacyProductionOrigin), {
				redirect: 'error',
				signal: AbortSignal.timeout(12_000)
			});
			const body = await asset.arrayBuffer();
			assert.equal(asset.status, 200, 'Entry kandidat Pages belum tersedia');
			assert.equal(
				immutableAssetHash(body),
				nextFiles[nextEntry.slice(1)],
				'Hash entry kandidat Pages berubah'
			);
		}
		await rolloutWorkerVersions(plan, {
			active: ({ branch, name }) => activeVersion(branch, name),
			promote: async ({ branch, name, file, before, next }, version) => {
				if (version === next) {
					await assertGatewayState();
					if (rolling) await assertPreparedPages();
				}
				await deployWorkerVersion(name, file, tokens[branch], {
					from: version === next ? before : next,
					to: version,
					active: () => activeVersion(branch, name)
				});
			},
			verify: async ({ branch, before }, version) => {
				await verifyBranch(branch, version === before ? beforeEntry : nextEntry);
				if (version === before)
					console.log(`${branch}: versi Worker sebelumnya terverifikasi kembali.`);
			},
			finalize: rolling ? () => deployRollingPages('finish') : undefined
		});
	} else {
		for (const branch of branches) {
			await deploy(branch, config.backends[branch], {
				BRANCH_RELAY_SECRET: derive(`candidate-relay:${branch}`),
				...(connectPaused ? { BRANCH_STORAGE_SECRET: derive(`production-storage:${branch}`) } : {}),
				...(prepareOperational
					? { POS_PRICE_SIGNING_KEY: derive(`production-price:${branch}`) }
					: {}),
				...(activateClosed ? { BRANCH_ACTIVATION_SECRET: activationKey(branch) } : {}),
				...(serveOperational
					? { BRANCH_MAINTENANCE_SECRET: derive(`production-maintenance:${branch}`) }
					: {})
			});
			await verifyBranch(branch);
		}
	}
	if (connectPaused) {
		await assertGatewayState();
		if (activateClosed) {
			for (const branch of branches) {
				const host = config.gateway.vars[`BRANCH_ORIGIN_${branch.toUpperCase()}`];
				const response = await fetch(`${host}/internal/cutover/activate`, {
					method: 'POST',
					headers: {
						'x-zatiaras-relay-key': derive(`candidate-relay:${branch}`),
						'x-zatiaras-relay-branch': branch,
						'x-zpos-cutover-activation': activationKey(branch)
					},
					redirect: 'error',
					signal: AbortSignal.timeout(30_000)
				});
				assert.equal(response.status, 204, `${branch}: aktivasi belum pasti; pertahankan jeda`);
				assert.equal(response.headers.get('x-zpos-coordinator-shift'), 'closed');
				await appendFile(
					process.env.GITHUB_STEP_SUMMARY,
					`- ${branch}: koordinator aktif, shift tertutup dan fence D1 terverifikasi.\n`
				);
				console.log(
					`${branch}: koordinator aktif dengan shift tertutup dan fence D1 terverifikasi`
				);
			}
			await assertGatewayState();
		}
		console.log(
			`Ketiga backend terverifikasi. Pages produksi tetap ${refreshLive ? 'buka' : 'dijeda'}.`
		);
	} else {
		await deploy('samarinda', config.gateway, {
			BRANCH_ROUTE_SECRET: derive('candidate-route'),
			...Object.fromEntries(
				branches.map((branch) => [
					`BRANCH_RELAY_${branch.toUpperCase()}`,
					derive(`candidate-relay:${branch}`)
				])
			)
		});
		await verifyHttpStatus(
			`${config.gateway.vars.BRANCH_PUBLIC_ORIGIN}/login`,
			503,
			undefined,
			async (response) => {
				const body = await response.json().catch(() => null);
				return body?.message === 'Kasir sedang dalam pemeliharaan';
			}
		);
		console.log('Gateway kandidat terverifikasi dijeda; tidak ada rute produksi yang diubah');
	}
} finally {
	try {
		await baseline?.clean();
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}
