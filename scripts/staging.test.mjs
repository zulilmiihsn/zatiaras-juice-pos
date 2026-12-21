import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import {
	applyDatabaseIds,
	missingStagingIds,
	STAGING_CONFIGS,
	STAGING_DATABASES
} from './staging.mjs';

import { selectedBackend } from './drill-single-staging-worker.mjs';
import { selectSingleProductionBranch } from './deploy-single-production-worker.mjs';
import { watchedProductionTargets } from './check-production-sibling-versions.mjs';
import { buildBranchStagingConfigs } from './branch-account-staging-config.mjs';
import { deployBranchStagingPages } from './deploy-branch-staging-pages.mjs';
import {
	buildBranchProductionCandidateConfigs,
	buildProductionPagesGatewayConfig,
	buildSingleProductionBackendConfig
} from './branch-production-candidate-config.mjs';
import { checkActiveBranchBackupReadiness } from './check-active-branch-backup-readiness.mjs';
import { rolloutWorkerVersions, soleWorkerVersion } from './rolling-worker-versions.mjs';
import { exerciseRollingPages } from './test-fixtures/rolling-pages-staging.mjs';
import { assertRollingReleaseEvidence } from './production-rolling-evidence.mjs';
import { wrangler } from './deploy-branch-worker-cli.mjs';
import { assertReleaseMigrationLedger, sha256Hex } from './preflight-release.mjs';
import {
	immutableAssetHash,
	immutablePageAssets,
	mergeVerifiedImmutableAssets,
	waitForPublicPagesAssets
} from './pages-release-assets.mjs';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const production = ['wrangler.jsonc', 'wrangler.pages.jsonc', 'wrangler.realtime.jsonc'].map(read);
const productionIds = new Set(
	production.flatMap((text) =>
		[...text.matchAll(/"database_id": "([0-9a-f-]{36})"/g)].map((m) => m[1])
	)
);

test('Deploy stays within the GitHub manual dispatch input limit', () => {
	const workflow = read('.github/workflows/deploy.yml');
	// This workflow has one dispatch trigger. Count only its top-level inputs.
	const dispatch = workflow.match(/^ {4}inputs:\r?\n([\s\S]*?)(?=^env:)/m)?.[1];
	assert.ok(dispatch);
	const fields = [...dispatch.matchAll(/^ {6}[\w-]+:\s*$/gm)];
	assert.ok(
		fields.length > 0 && fields.length <= 25,
		`GitHub dispatch tidak menerima ${fields.length} input`
	);
});

function deployGuard(step) {
	const workflow = read('.github/workflows/deploy.yml').replace(/\r\n/g, '\n');
	const block = workflow.split(`      - name: ${step}\n`)[1]?.split('\n      - name: ')[0];
	const command = block?.split('        run: |\n')[1];
	assert.ok(command, `Shell gate workflow tidak ditemukan: ${step}`);
	return { block, command: command.replace(/^ {10}/gm, '') };
}

test('development is a staging source but never authorizes production actions or a live dispatch', () => {
	const { block, command } = deployGuard('Validate Release Inputs');
	const trusted = 'refs/heads/main';
	const development = 'refs/heads/development';
	const current = {
		...Object.fromEntries(
			[...block.matchAll(/^ {10}(BRANCH_[A-Z0-9_]+): /gm)].map(([, name]) => [name, 'false'])
		),
		BRANCH_PUBLIC_OPEN_ACK: '',
		BRANCH_ACTIVATION_ACK: '',
		RELEASE_TARGET: 'branch-account-staging',
		RELEASE_SOURCE_REF: 'development',
		RELEASE_COMMIT_SHA: 'a'.repeat(40),
		RELEASE_CI_RUN_ID: '1234',
		RELEASE_DRY_RUN: 'true',
		GITHUB_REF: development
	};
	const runGuard = (overrides) =>
		spawnSync('bash', ['-euc', command], {
			env: { ...process.env, ...current, ...overrides },
			encoding: 'utf8',
			timeout: 5000
		});
	for (const overrides of [
		{},
		{ GITHUB_REF: trusted },
		{
			GITHUB_REF: trusted,
			RELEASE_SOURCE_REF: 'main',
			BRANCH_PRODUCTION_CANDIDATE: 'refresh',
			RELEASE_DRY_RUN: 'false'
		}
	]) {
		const result = runGuard(overrides);
		assert.equal(result.status, 0, result.stderr ?? result.error?.message);
	}
	for (const overrides of [
		{ RELEASE_DRY_RUN: 'false' },
		{ RELEASE_DRY_RUN: 'false', GITHUB_REF: trusted },
		{
			RELEASE_DRY_RUN: 'false',
			RELEASE_SOURCE_REF: 'release/branch-account-staging',
			GITHUB_REF: trusted
		},
		{ RELEASE_DRY_RUN: 'false', RELEASE_SOURCE_REF: 'release/unreviewed', GITHUB_REF: trusted },
		{ RELEASE_DRY_RUN: 'other' },
		{ GITHUB_REF: 'refs/heads/release/branch-account-staging' },
		{ RELEASE_TARGET: 'production' },
		{ GITHUB_REF: trusted, BRANCH_PRODUCTION_CANDIDATE: 'refresh' },
		{ GITHUB_REF: trusted, BRANCH_PRODUCTION_PAGES_PAUSED: 'refresh' },
		{ GITHUB_REF: trusted, BRANCH_BACKUP_READINESS: 'true' },
		{ GITHUB_REF: trusted, BRANCH_ROUTE_DRILL: 'rolling:4567' },
		{ RELEASE_SOURCE_REF: 'development/test' }
	]) {
		const result = runGuard(overrides);
		assert.equal(result.status, 1, JSON.stringify(overrides));
	}
});

test('development staging artifacts require successful CI on the development branch', () => {
	const { command } = deployGuard('Verify Successful CI Run');
	const sha = 'a'.repeat(40);
	const gh =
		'gh() { printf "%s\\tsuccess\\t.github/workflows/ci.yml\\t%s\\t%s\\t%s\\n" "$RELEASE_COMMIT_SHA" "$CI_BRANCH" "$CI_EVENT" "$CI_REPO"; }';
	const runGuard = (ciBranch, sourceBranch, ciEvent = 'push', ciRepo = 'owner/repo') =>
		spawnSync('bash', ['-euc', `${gh}\n${command}`], {
			env: {
				...process.env,
				RELEASE_SOURCE_REF: sourceBranch,
				RELEASE_COMMIT_SHA: sha,
				RELEASE_CI_RUN_ID: '1234',
				GITHUB_REPOSITORY: 'owner/repo',
				CI_BRANCH: ciBranch,
				CI_REPO: ciRepo,
				CI_EVENT: ciEvent
			},
			encoding: 'utf8',
			timeout: 5000
		});
	assert.equal(runGuard('development', 'development').status, 0);
	assert.equal(runGuard('main', 'development').status, 1);
	assert.equal(runGuard('release/other', 'main').status, 1);
	assert.equal(runGuard('development', 'development', 'pull_request').status, 1);
	assert.equal(runGuard('development', 'development', 'push', 'other/repo').status, 1);
});

test('production refresh requires the complete ordered migration ledger from its artifact', () => {
	const file = 'drizzle/meta/manifest.json';
	const manifest = read(file);
	const artifact = { migration_checksums: { [file]: sha256Hex(manifest) } };
	const expected = Object.keys(JSON.parse(manifest)).sort();
	assert.doesNotThrow(() => assertReleaseMigrationLedger(artifact, expected, 'berau'));
	for (const wrong of [
		expected.slice(0, -1),
		expected.slice(1),
		expected.toReversed(),
		[...expected, '9999_future.sql']
	])
		assert.throws(
			() => assertReleaseMigrationLedger(artifact, wrong, 'berau'),
			/ledger D1 tidak cocok/
		);
	assert.throws(() =>
		assertReleaseMigrationLedger({ migration_checksums: { [file]: 'wrong' } }, expected, 'berau')
	);
});

test('Wrangler without a token cannot publish a Worker', () => {
	assert.throws(
		() => wrangler('unowned-worker', './missing.json', undefined, ['deploy']),
		/memerlukan token/
	);
});

test('production rolling requires staging proof for the exact artifact pair and unchanged schema', () => {
	const previous = 'a'.repeat(40);
	const candidate = 'b'.repeat(40);
	const manifest = {
		schema: 2,
		artifact_root: '.svelte-kit/cloudflare',
		config_checksums: { config: 'a' },
		migration_checksums: { schema: 'b' }
	};
	const before = { ...manifest, commit_sha: previous };
	const next = { ...manifest, commit_sha: candidate };
	const proof = { schema: 1, target: 'branch-account-staging', previous, candidate };
	const expected = { previous, candidate };
	assert.doesNotThrow(() => assertRollingReleaseEvidence(before, next, proof, expected));
	for (const wrong of [
		{ ...proof, previous: 'c'.repeat(40) },
		{ ...proof, candidate: previous },
		{ ...proof, target: 'production' }
	])
		assert.throws(
			() => assertRollingReleaseEvidence(before, next, wrong, expected),
			/pasangan versi/
		);
	assert.throws(
		() =>
			assertRollingReleaseEvidence(
				before,
				{ ...next, migration_checksums: { schema: 'c' } },
				proof,
				expected
			),
		/skema/
	);
	assert.throws(
		() =>
			assertRollingReleaseEvidence(
				before,
				{ ...next, config_checksums: { config: 'c' } },
				proof,
				expected
			),
		/konfigurasi/
	);
});

test('rollback planning requires one active Worker version at 100% traffic', () => {
	const version_id = '00000000-0000-4000-8000-000000000001';
	assert.equal(
		soleWorkerVersion({ deployments: [{ versions: [{ version_id, percentage: 100 }] }] }),
		version_id
	);
	assert.throws(
		() => soleWorkerVersion({ deployments: [{ versions: [{ version_id, percentage: 50 }] }] }),
		/satu versi/
	);
	assert.throws(
		() =>
			soleWorkerVersion({
				deployments: [
					{
						versions: [
							{ version_id, percentage: 50 },
							{ version_id, percentage: 50 }
						]
					}
				]
			}),
		/satu versi/
	);
});

await test('Pages rolling rehearsal refuses real projects and does not overwrite existing fixtures', async (t) => {
	const read = t.mock.method(globalThis, 'fetch', async (_url, { method }) => {
		assert.equal(method, 'GET');
		return Response.json({ success: true, result: { name: 'existing fixture' } });
	});
	const exerciseWorkers = () =>
		assert.fail('Cannot change Workers without an isolated Pages project');
	const options = { account: '1'.repeat(32), token: 'synthetic-placeholder', dir: '.' };
	await assert.rejects(
		exerciseRollingPages({ ...options, name: 'zatiaraspos-staging' }, exerciseWorkers)
	);
	assert.equal(read.mock.callCount(), 0);
	await assert.rejects(
		exerciseRollingPages({ ...options, name: 'zpos-route-pages-1234-1-01234567' }, exerciseWorkers),
		/nama fixture sudah digunakan/
	);
	assert.equal(read.mock.callCount(), 1);
});

await test('Worker rollout rolls back only its own versions and stops before changing another branch', async (t) => {
	const branches = ['samarinda', 'balikpapan', 'berau'];
	for (const scenario of [
		'healthy',
		'verification failure',
		'ambiguous promotion',
		'external version',
		'lost confirmation',
		'stale initial version'
	]) {
		await t.test(scenario, async () => {
			const plan = branches.map((branch, i) => ({
				branch,
				before: `00000000-0000-4000-8000-${i + 1}00000000000`,
				next: `00000000-0000-4000-8000-${i + 4}00000000000`
			}));
			const [first, failing, last] = plan;
			const unexpected = '00000000-0000-4000-8000-999999999999';
			const current = new Map(plan.map((target) => [target.branch, target.before]));
			const writes = [];
			const verified = [];
			if (scenario === 'stale initial version') current.set(last.branch, unexpected);
			const run = () =>
				rolloutWorkerVersions(plan, {
					active: async ({ branch }) => current.get(branch),
					promote: async (target, version) => {
						writes.push([target.branch, version]);
						if (scenario === 'lost confirmation' && target === failing && version === target.next)
							throw Error('timeout sebelum status diketahui');
						current.set(target.branch, version);
						if (scenario === 'ambiguous promotion' && target === failing && version === target.next)
							throw Error('timeout sesudah perubahan');
					},
					verify: async (target, version) => {
						verified.push([target.branch, version]);
						if (target !== failing || version !== target.next) return;
						if (scenario === 'external version') current.set(target.branch, unexpected);
						if (['verification failure', 'external version'].includes(scenario))
							throw Error('probe gagal');
					}
				});
			if (scenario === 'healthy') {
				await run();
				assert.deepEqual(
					writes,
					plan.map((x) => [x.branch, x.next])
				);
				return;
			}
			if (scenario === 'stale initial version') {
				await assert.rejects(run(), /versi aktif berubah/);
				assert.deepEqual(writes, []);
				return;
			}
			await assert.rejects(
				run(),
				/probe gagal|timeout sesudah perubahan|Rollback Worker belum terverifikasi/
			);
			const canUndoFailed = ['verification failure', 'ambiguous promotion'].includes(scenario);
			assert.deepEqual(writes, [
				[first.branch, first.next],
				[failing.branch, failing.next],
				...(canUndoFailed ? [[failing.branch, failing.before]] : []),
				[first.branch, first.before]
			]);
			assert.equal(current.get(first.branch), first.before);
			assert.equal(
				current.get(failing.branch),
				scenario === 'external version' ? unexpected : failing.before
			);
			assert.equal(current.get(last.branch), last.before);
			assert.ok(
				verified.some(([branch, version]) => branch === first.branch && version === first.before)
			);
		});
	}
});

await test('a failed final Pages publish rolls back all promoted Worker versions', async () => {
	const plan = ['samarinda', 'balikpapan', 'berau'].map((branch, i) => ({
		branch,
		before: `00000000-0000-4000-8000-${i + 1}00000000000`,
		next: `00000000-0000-4000-8000-${i + 4}00000000000`
	}));
	const activeVersions = new Map(plan.map(({ branch, before }) => [branch, before]));
	const writes = [];
	await assert.rejects(
		rolloutWorkerVersions(plan, {
			active: async ({ branch }) => activeVersions.get(branch),
			promote: async ({ branch }, version) => {
				writes.push([branch, version]);
				activeVersions.set(branch, version);
			},
			verify: async ({ branch }, version) => assert.equal(activeVersions.get(branch), version),
			finalize: async () => {
				for (const { branch, next } of plan) assert.equal(activeVersions.get(branch), next);
				throw Error('Pages gagal, shell persiapan tetap tersedia');
			}
		}),
		/Pages gagal/
	);
	assert.deepEqual(writes, [
		...plan.map(({ branch, next }) => [branch, next]),
		...plan.toReversed().map(({ branch, before }) => [branch, before])
	]);
});

await test('Pages staging never moves the Worker if the project cannot be safely claimed', async (t) => {
	const options = {
		config: { name: 'zatiaraspos-staging' },
		account: '1'.repeat(32),
		token: '',
		sha: 'a'.repeat(40),
		prepareGateway: () => assert.fail('Cannot update gateway before Pages identity is verified')
	};
	await t.test('rejects an existing Git-connected project', async (t) => {
		const read = t.mock.method(globalThis, 'fetch', async () =>
			Response.json({
				success: true,
				result: {
					name: options.config.name,
					subdomain: 'zatiaraspos-staging.pages.dev',
					production_branch: 'main',
					source: { type: 'github' }
				}
			})
		);
		await assert.rejects(deployBranchStagingPages(options), /unggahan langsung/);
		assert.equal(read.mock.callCount(), 1);
		assert.equal(read.mock.calls[0].arguments[1].method, 'GET');
	});
	await t.test(
		'rejects a rolling staging rehearsal when the previous release is not live',
		async (t) => {
			const read = t.mock.method(globalThis, 'fetch', async () =>
				Response.json({
					success: true,
					result: {
						name: options.config.name,
						subdomain: 'zatiaraspos-staging.pages.dev',
						production_branch: 'main',
						canonical_deployment: {
							id: 'before',
							environment: 'production',
							deployment_trigger: { metadata: { commit_hash: 'b'.repeat(40), branch: 'main' } }
						}
					}
				})
			);
			await assert.rejects(
				deployBranchStagingPages({ ...options, previousSha: 'c'.repeat(40) }),
				/baseline.*aktif/i
			);
			assert.equal(read.mock.callCount(), 1);
		}
	);
	await t.test(
		'rolling rehearsal prepares assets then refuses a concurrent Pages change',
		async (t) => {
			const previousSha = 'b'.repeat(40);
			let reads = 0;
			let prepared = false;
			t.mock.method(globalThis, 'fetch', async () =>
				Response.json({
					success: true,
					result: {
						name: options.config.name,
						subdomain: 'zatiaraspos-staging.pages.dev',
						production_branch: 'main',
						canonical_deployment: {
							id: `deployment-${++reads}`,
							environment: 'production',
							deployment_trigger: { metadata: { commit_hash: previousSha, branch: 'main' } }
						}
					}
				})
			);
			await assert.rejects(
				deployBranchStagingPages({
					...options,
					previousSha,
					prepareGateway: () => {
						assert.equal(reads, 1);
						prepared = true;
					}
				}),
				/Pages staging berubah/
			);
			assert.equal(prepared, true);
			assert.equal(reads, 2);
		}
	);
	await t.test('does not touch Workers when Pages creation is denied', async (t) => {
		const requests = [];
		t.mock.method(globalThis, 'fetch', async (url, init) => {
			requests.push([url, init.method, init.body]);
			return init.method === 'GET'
				? new Response(null, { status: 404 })
				: Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 403 });
		});
		await assert.rejects(deployBranchStagingPages(options), /HTTP 403/);
		assert.deepEqual(
			requests.map(([url, method]) => [new URL(url).pathname, method]),
			[
				[`/client/v4/accounts/${options.account}/pages/projects/zatiaraspos-staging`, 'GET'],
				[`/client/v4/accounts/${options.account}/pages/projects`, 'POST']
			]
		);
		assert.deepEqual(JSON.parse(requests[1][2]), {
			name: options.config.name,
			production_branch: 'main'
		});
	});
});

await test('Pages checks immutable entrypoints referenced by backend SSR', () => {
	const app = '/_app/immutable/entry/app.26jU_AFV.js';
	const start = '/_app/immutable/entry/start.BwGQqvKX.js';
	const css = '/_app/immutable/assets/0.A-b_9.css';
	assert.deepEqual(
		immutablePageAssets(
			`<link href=".${css}"><script>import('.${start}');import('.${app}');import('.${app}')</script>`
		),
		[css, app, start]
	);
	assert.throws(() => immutablePageAssets('<html>paused</html>'), /Entry aplikasi tidak ditemukan/);
});

await test('Pages hash handles files and fetched response bytes identically', async () => {
	const bytes = Buffer.from('export const warning = "24 jam";');
	const response = new Response(bytes);
	assert.equal(immutableAssetHash(await response.arrayBuffer()), immutableAssetHash(bytes));
});

await test('Pages waits for public login and assets to converge after canonical promotion', async () => {
	const app = '/_app/immutable/entry/app.new.js';
	const expected = Buffer.from('matching bytes');
	const hashes = new Map([[app, immutableAssetHash(expected)]]);
	let current = true;
	let html = '/_app/immutable/entry/app.old.js';
	let asset = () => new Response(null, { status: 404 });
	const fetchPublic = async (path) =>
		path === '/login'
			? new Response(`<script>import('.${html}')</script>`, {
					headers: { 'x-zpos-gateway': 'branch-open' }
				})
			: asset();
	const verify = (delays, expectedLoginEntry) =>
		waitForPublicPagesAssets(fetchPublic, hashes, async () => current, {
			delays,
			expectedLoginEntry
		});
	await assert.rejects(verify([0]), /Login publik belum merujuk aset rilis/);
	hashes.set(html, immutableAssetHash(expected));
	await assert.rejects(verify([0], app), /Login publik belum memakai versi yang diminta/);
	hashes.delete(html);
	html = app;
	await assert.rejects(verify([0, 0]), /Aset publik tidak tersedia/);
	let attempts = 0;
	asset = () => (++attempts === 1 ? new Response(null, { status: 404 }) : new Response(expected));
	await verify([0, 0]);
	assert.equal(attempts, 2);
	asset = () => new Response('different bytes');
	await assert.rejects(verify([0, 0]), /Hash aset publik berbeda/);
	current = false;
	await assert.rejects(verify([0]), /Deployment Pages berubah/);
});

await test('Pages retains both immutable builds without copying mutable files or overwriting bytes', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'zpos-pages-retention-'));
	try {
		const oldRoot = join(dir, 'previous');
		const newRoot = join(dir, 'pages');
		const entry = '_app/immutable/entry';
		const chunks = '_app/immutable/chunks';
		const oldApp = `${entry}/app.old.js`;
		const newApp = `${entry}/app.new.js`;
		const shared = `${chunks}/shared.js`;
		const oldBytes = Buffer.from("import '../chunks/shared.js'");
		const sharedBytes = Buffer.from('export const example = 1;');
		await mkdir(join(oldRoot, entry), { recursive: true });
		await mkdir(join(oldRoot, chunks), { recursive: true });
		await mkdir(join(newRoot, entry), { recursive: true });
		await mkdir(join(newRoot, chunks), { recursive: true });
		await writeFile(join(oldRoot, oldApp), oldBytes);
		await writeFile(join(oldRoot, shared), sharedBytes);
		await writeFile(join(oldRoot, 'service-worker.js'), 'old worker');
		await writeFile(join(newRoot, newApp), 'new app');
		await writeFile(join(newRoot, shared), sharedBytes);
		await writeFile(join(newRoot, 'service-worker.js'), 'new worker');
		const files = {
			[oldApp]: immutableAssetHash(oldBytes),
			[shared]: immutableAssetHash(sharedBytes),
			'service-worker.js': immutableAssetHash(Buffer.from('old worker'))
		};
		const retain = (hashes = files) => mergeVerifiedImmutableAssets(oldRoot, newRoot, hashes);
		await retain();
		assert.deepEqual(await readFile(join(newRoot, oldApp)), oldBytes);
		assert.deepEqual(await readFile(join(newRoot, shared)), sharedBytes);
		assert.equal(await readFile(join(newRoot, newApp), 'utf8'), 'new app');
		assert.equal(await readFile(join(newRoot, 'service-worker.js'), 'utf8'), 'new worker');
		await assert.rejects(
			retain({ ...files, '_app/immutable/../../_worker.js': files[oldApp] }),
			/Path aset immutable tidak valid/
		);
		await assert.rejects(
			retain({ ...files, [oldApp]: 'a'.repeat(64) }),
			/Hash aset sebelumnya tidak cocok/
		);
		await writeFile(join(newRoot, shared), 'different bytes');
		await assert.rejects(
			retain(),
			/Kedua rilis memakai path immutable yang sama dengan isi berbeda/
		);
		assert.equal(await readFile(join(newRoot, shared), 'utf8'), 'different bytes');
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

await test('retired D1 mutation entrypoints refuse remote execution', () => {
	for (const [script, args, expected] of [
		[
			'd1-restore.mjs',
			['--database', 'DB_SAMARINDA_GROUP', '--file', 'does-not-exist.sql'],
			/Target legacy dipensiunkan/
		],
		['migrate-production.mjs', ['--live', '--apply'], /Migrasi remote legacy dinonaktifkan/],
		[
			'rollback-migration.mjs',
			['--live', '--apply', '--shard', 'DB_SAMARINDA_GROUP', '--file', 'does-not-exist.sql'],
			/Rollback remote legacy dinonaktifkan/
		],
		[
			'wipe-branch-history.mjs',
			[
				'--live',
				'--apply',
				'--branch',
				'samarinda',
				'--confirm',
				'samarinda',
				'--backup-manifest',
				'does-not-exist.json'
			],
			/Wipe remote legacy dinonaktifkan/
		]
	]) {
		const result = spawnSync(process.execPath, [`scripts/${script}`, ...args], {
			encoding: 'utf8',
			timeout: 15_000
		});
		assert.equal(result.status, 1, script);
		assert.match(result.stderr, expected);
	}
	const pkg = JSON.parse(read('package.json'));
	for (const script of [
		'deploy:all',
		'deploy:pages',
		'deploy:realtime',
		'staging:setup',
		'deploy:staging:pages',
		'deploy:staging:realtime',
		'd1:migrate:staging',
		'd1:migrate:live'
	])
		assert.equal(pkg.scripts[script], 'node scripts/retired-legacy-target.mjs');
});

await test('staging configs never point at production resources', () => {
	for (const file of STAGING_CONFIGS) {
		const text = read(file);
		for (const id of productionIds) assert.ok(!text.includes(id), `${file} memuat ID D1 produksi`);
		for (const name of text.matchAll(
			/"(?:database_name|bucket_name|name|script_name)": "([^"]+)"/g
		))
			assert.match(
				name[1],
				/-staging$|^REALTIME_HUB$/,
				`${file}: ${name[1]} bukan resource staging`
			);
	}
});

await test('branch staging gateway has no data bindings and backends are account-scoped', () => {
	const branches = ['samarinda', 'balikpapan', 'berau'];
	const backends = Object.fromEntries(
		branches.map((branch, index) => [
			branch,
			{
				name: `zpos-${branch}-staging`,
				subdomain: branch,
				accountId: String(index + 1).repeat(32),
				databaseId: `${String(index + 1).repeat(8)}-1111-4111-8111-111111111111`
			}
		])
	);
	const input = {
		gateway: { ...backends.samarinda, name: 'zpos-gateway-staging' },
		backends,
		main: '/fixture/worker.mjs',
		publicAssets: '/fixture/assets'
	};
	const configs = buildBranchStagingConfigs(input);
	for (const branch of ['samarinda', 'berau'])
		assert.equal(selectedBackend(`single:${branch}`, configs).config, configs.backends[branch]);
	for (const mode of ['single:balikpapan', 'single:all', '', 'true'])
		assert.throws(() => selectedBackend(mode, configs));
	assert.throws(() =>
		selectedBackend('single:berau', { backends: { berau: configs.backends.samarinda } })
	);
	assert.equal(configs.gateway.vars.BRANCH_PUBLIC_ORIGIN, 'https://zatiaraspos-staging.pages.dev');
	assert.equal(
		configs.gateway.vars.BRANCH_STAGING_ALIAS_ORIGIN,
		'https://zpos-gateway-staging.samarinda.workers.dev'
	);
	assert.deepEqual(configs.pages.services, [
		{ binding: 'STAGING_GATEWAY', service: 'zpos-gateway-staging', entrypoint: 'StagingGateway' }
	]);
	assert.equal(configs.pages.name, 'zatiaraspos-staging');
	assert.equal(configs.pages.d1_databases, undefined);
	assert.equal(configs.pages.r2_buckets, undefined);
	assert.equal(configs.gateway.d1_databases, undefined);
	assert.equal(configs.gateway.durable_objects, undefined);
	assert.equal(configs.gateway.r2_buckets, undefined);
	assert.equal(configs.gateway.triggers, undefined);
	for (const branch of branches) {
		const config = configs.backends[branch];
		assert.equal(config.account_id, backends[branch].accountId);
		assert.deepEqual(
			config.d1_databases.map((item) => item.binding),
			[`DB_${branch.toUpperCase()}_GROUP`]
		);
		assert.equal(config.vars.KIOSK_PROJECTION_BRANCHES, branch);
		assert.equal(config.vars.KIOSK_PRODUCTION_PILOT, undefined);
		assert.equal(
			config.migrations.some((item) => item.tag === 'v3-native-android-push'),
			branch === 'samarinda'
		);
		assert.equal(
			config.vars.NATIVE_ANDROID_PUSH_MODE,
			branch === 'samarinda' ? 'staging' : undefined
		);
		assert.equal(
			config.vars.NATIVE_ANDROID_PUSH_HOST,
			branch === 'samarinda' ? 'zatiaraspos-staging.pages.dev' : undefined
		);
		assert.equal(
			config.vars.NATIVE_ANDROID_FCM_PROJECT_ID,
			branch === 'samarinda' ? 'zatiaraspos-staging' : undefined
		);
		assert.equal(config.triggers, undefined);
		assert.equal(config.r2_buckets, undefined);
		assert.equal(config.vars.BRANCH_PUBLIC_ORIGIN, 'https://zatiaraspos-staging.pages.dev');
		assert.equal(config.vars.BRANCH_STAGING_ALIAS_ORIGIN, undefined);
		assert.equal(
			configs.gateway.vars[`BRANCH_ORIGIN_${branch.toUpperCase()}`],
			`https://zpos-${branch}-staging.${branch}.workers.dev`
		);
		assert.equal(config.assets.run_worker_first, true);
		assert.ok(!Object.keys(config.vars).some((key) => /SECRET|RELAY/.test(key)));
	}
	assert.throws(
		() =>
			buildBranchStagingConfigs({
				...input,
				backends: {
					...backends,
					berau: { ...backends.berau, accountId: backends.balikpapan.accountId }
				}
			}),
		/akun backend berbeda/
	);
	const withBucket = (bucketName) =>
		buildBranchStagingConfigs({
			...input,
			backends: { ...backends, berau: { ...backends.berau, bucketName } }
		});
	assert.deepEqual(withBucket('zpos-berau-assets-staging').backends.berau.r2_buckets, [
		{ binding: 'STORAGE', bucket_name: 'zpos-berau-assets-staging' }
	]);
	assert.throws(() => withBucket('zatiaras-assets'), /bucket R2 staging tidak valid/);
	const storageInput = {
		...input,
		storageMain: '/fixture/storage.ts',
		sharedStorage: { bucketName: 'zpos-shared-assets-staging' }
	};
	const shared = buildBranchStagingConfigs(storageInput);
	assert.equal(shared.storage.account_id, backends.samarinda.accountId);
	assert.deepEqual(shared.storage.r2_buckets, [
		{ binding: 'STORAGE', bucket_name: 'zpos-shared-assets-staging' }
	]);
	assert.equal(shared.storage.d1_databases, undefined);
	assert.equal(shared.gateway.r2_buckets, undefined);
	assert.deepEqual(shared.backends.samarinda.services, [
		{ binding: 'BRANCH_STORAGE_LOCAL', service: shared.storage.name }
	]);
	for (const config of Object.values(shared.backends)) {
		assert.equal(config.r2_buckets, undefined);
		assert.equal(
			config.vars.BRANCH_STORAGE_ORIGIN,
			'https://zpos-storage-staging.samarinda.workers.dev'
		);
	}
	assert.throws(
		() =>
			buildBranchStagingConfigs({
				...storageInput,
				sharedStorage: { bucketName: 'zatiaras-assets' }
			}),
		/R2 bersama staging tidak valid/
	);
	assert.throws(
		() =>
			buildBranchStagingConfigs({ ...input, gateway: { ...input.gateway, name: 'zatiaraspos' } }),
		/staging tidak valid/
	);
});

await test('production candidates remain paused and never bind active or staging resources', () => {
	const names = ['samarinda', 'balikpapan', 'berau'];
	const id = (n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
	const backends = Object.fromEntries(
		names.map((branch, i) => [
			branch,
			{
				name: `zpos-${branch}-staging`,
				subdomain: branch,
				accountId: String(i + 1).repeat(32),
				databaseId: id(i + 1)
			}
		])
	);
	const destinations = Object.fromEntries(
		names.map((branch, i) => [branch, { name: `zatiaraspos-${branch}`, id: id(i + 4) }])
	);
	const input = {
		inventory: { gateway: { ...backends.samarinda, name: 'zpos-gateway-staging' }, backends },
		destinations,
		main: 'fixture',
		publicAssets: 'fixture',
		liveConfig: production.join('\n')
	};
	const { gateway, backends: configs } = buildBranchProductionCandidateConfigs(input);
	assert.equal(gateway.vars.BRANCH_CUTOVER_STATE, 'paused');
	assert.equal(gateway.vars.BRANCH_PRODUCTION_CANDIDATE, 'yes');
	assert.equal(gateway.routes, undefined);
	assert.equal(gateway.d1_databases, undefined);
	for (const branch of names) {
		const worker = configs[branch];
		assert.deepEqual(
			worker.d1_databases.map(({ database_id }) => database_id),
			[destinations[branch].id]
		);
		assert.equal(worker.account_id, backends[branch].accountId);
		assert.equal(worker.vars.BRANCH_CUTOVER_STATE, 'paused');
		assert.equal(worker.r2_buckets, undefined);
		assert.equal(worker.triggers, undefined);
		assert.equal(worker.routes, undefined);
	}
	const connected = buildBranchProductionCandidateConfigs({ ...input, connectPaused: true });
	assert.deepEqual(connected.gateway, gateway, 'Connecting backend must not change any gateway');
	for (const branch of names) {
		const worker = connected.backends[branch];
		assert.equal(worker.vars.BRANCH_CUTOVER_STATE, 'paused');
		assert.equal(worker.vars.BRANCH_PRODUCTION_CANDIDATE, 'yes');
		assert.equal(worker.vars.BRANCH_CONNECTION_PROBE, 'yes');
		assert.equal(worker.vars.BRANCH_PUBLIC_ORIGIN, 'https://zatiaraspos.pages.dev');
		assert.equal(
			worker.vars.BRANCH_STORAGE_ORIGIN,
			'https://zatiaraspos-storage.samarinda.workers.dev'
		);
		assert.deepEqual(
			worker.services,
			branch === 'samarinda'
				? [{ binding: 'BRANCH_STORAGE_LOCAL', service: 'zatiaraspos-storage' }]
				: undefined
		);
		assert.equal(worker.r2_buckets, undefined);
		assert.equal(worker.triggers, undefined);
		assert.equal(worker.routes, undefined);
	}
	assert.throws(
		() => buildBranchProductionCandidateConfigs({ ...input, prepareOperational: true }),
		/backend yang terhubung/
	);
	const prepared = buildBranchProductionCandidateConfigs({
		...input,
		connectPaused: true,
		prepareOperational: true
	});
	assert.deepEqual(prepared.gateway, gateway);
	for (const branch of names) {
		const worker = prepared.backends[branch];
		assert.equal(worker.vars.BRANCH_CUTOVER_STATE, 'paused');
		assert.equal(worker.vars.BRANCH_PRODUCTION_CANDIDATE, 'yes');
		assert.equal(worker.vars.BRANCH_OPERATIONAL_READY, 'yes');
		assert.equal(worker.vars.KIOSK_PROJECTION_BRANCHES, branch);
		assert.deepEqual(worker.durable_objects.bindings, [
			{ name: 'REALTIME_HUB', class_name: 'RealtimeDurableObject' },
			{ name: 'BRANCH_MAINTENANCE', class_name: 'BranchMaintenanceAlarm' }
		]);
		assert.deepEqual(worker.migrations[1], {
			tag: 'v2',
			new_sqlite_classes: ['BranchMaintenanceAlarm']
		});
		assert.equal(worker.triggers, undefined);
		assert.equal(worker.routes, undefined);
	}
	assert.throws(
		() => buildBranchProductionCandidateConfigs({ ...input, serveOperational: true }),
		/memerlukan konfigurasi operasional/
	);
	const serving = buildBranchProductionCandidateConfigs({
		...input,
		connectPaused: true,
		prepareOperational: true,
		serveOperational: true
	});
	assert.deepEqual(
		serving.gateway,
		gateway,
		'Enabling authenticated relay must not open public Pages'
	);
	for (const branch of names) {
		const worker = serving.backends[branch];
		assert.equal(worker.vars.BRANCH_CUTOVER_STATE, 'open');
		assert.equal(worker.vars.BRANCH_PRODUCTION_CANDIDATE, 'no');
		assert.equal(worker.vars.BRANCH_OPERATIONAL_READY, 'yes');
		assert.deepEqual(worker.d1_databases, prepared.backends[branch].d1_databases);
		assert.deepEqual(worker.durable_objects, prepared.backends[branch].durable_objects);
		assert.equal(worker.routes, undefined);
	}
	for (const unsafeId of [backends.berau.databaseId, ...productionIds]) {
		assert.throws(
			() =>
				buildBranchProductionCandidateConfigs({
					...input,
					destinations: { ...destinations, berau: { ...destinations.berau, id: unsafeId } }
				}),
			/D1 kandidat bukan tujuan produksi terpisah/
		);
	}
});

await test('backup readiness treats only an authenticated closed/empty proof as verified', async () => {
	const branches = ['samarinda', 'balikpapan', 'berau'];
	const backends = Object.fromEntries(
		branches.map((branch, index) => [
			branch,
			{
				name: `zpos-${branch}-staging`,
				subdomain: branch,
				accountId: String(index + 1).repeat(32),
				databaseId: `${index + 1}0000000-1111-4111-8111-111111111111`
			}
		])
	);
	const inventory = { gateway: { ...backends.samarinda, name: 'zpos-gateway-staging' }, backends };
	const markers = {
		'cache-control': 'no-store',
		'x-zpos-operational-ready': 'yes',
		'x-zpos-coordinator-shift': 'closed'
	};
	const sentKeys = new Set();
	const results = await checkActiveBranchBackupReadiness(
		inventory,
		'a'.repeat(64),
		async (url, init) => {
			const branch = init.headers['x-zatiaras-relay-branch'];
			assert.equal(url.origin, `https://zatiaraspos-${branch}-candidate.${branch}.workers.dev`);
			assert.equal(url.pathname, '/internal/cutover/connection');
			assert.equal(url.search, '');
			assert.equal(init.method, 'GET');
			assert.equal(init.redirect, 'error');
			assert.match(init.headers['x-zatiaras-relay-key'], /^[a-f0-9]{64}$/);
			sentKeys.add(init.headers['x-zatiaras-relay-key']);
			if (branch === 'samarinda') return new Response(null, { status: 204, headers: markers });
			if (branch === 'balikpapan')
				return new Response(null, {
					status: 204,
					headers: { ...markers, 'x-zpos-coordinator-shift': 'uninitialized' }
				});
			return new Response(null, { status: 503 });
		}
	);
	assert.equal(sentKeys.size, 3);
	assert.deepEqual(results, [
		{ branch: 'samarinda', verified: true, httpStatus: 204 },
		{ branch: 'balikpapan', verified: false, httpStatus: 204 },
		{ branch: 'berau', verified: false, httpStatus: 503 }
	]);
	const disconnected = await checkActiveBranchBackupReadiness(
		inventory,
		'b'.repeat(64),
		async () => {
			throw new Error('network');
		}
	);
	assert.ok(disconnected.every((row) => !row.verified && row.httpStatus === null));
});

await test('every staging config binds all three shards', () => {
	for (const file of STAGING_CONFIGS) {
		const text = read(file);
		for (const [binding, name] of Object.entries(STAGING_DATABASES)) {
			assert.ok(text.includes(`"binding": "${binding}"`), `${file} tanpa ${binding}`);
			assert.ok(text.includes(`"database_name": "${name}"`), `${file} tanpa ${name}`);
		}
	}
});

await test('setup writes ids per binding; check blocks placeholders', () => {
	const ids = {
		DB_SAMARINDA_GROUP: '11111111-1111-4111-8111-111111111111',
		DB_BALIKPAPAN_GROUP: '22222222-2222-4222-8222-222222222222',
		DB_BERAU_GROUP: '33333333-3333-4333-8333-333333333333'
	};
	for (const file of STAGING_CONFIGS) {
		const updated = applyDatabaseIds(read(file), ids);
		for (const id of Object.values(ids)) assert.ok(updated.includes(id));
		assert.equal(missingStagingIds(() => updated).length, 0);
		// Idempoten: ID lama terganti, bukan bertambah.
		const again = applyDatabaseIds(updated, {
			...ids,
			DB_BERAU_GROUP: '44444444-4444-4444-8444-444444444444'
		});
		assert.ok(!again.includes(ids.DB_BERAU_GROUP));
	}
	assert.equal(missingStagingIds(() => '"database_id": "STAGING_ID_DB_BERAU_GROUP"').length, 2);
});

await test('single-branch production release and dual-asset Pages guardrails exclude Balikpapan mutations', () => {
	const { block, command } = deployGuard('Validate Release Inputs');
	const baseEnv = {
		...Object.fromEntries(
			[...block.matchAll(/^ {10}(BRANCH_[A-Z0-9_]+): /gm)].map(([, name]) => [name, 'false'])
		),
		BRANCH_PUBLIC_OPEN_ACK: '',
		BRANCH_ACTIVATION_ACK: '',
		RELEASE_TARGET: 'branch-account-staging',
		RELEASE_SOURCE_REF: 'main',
		RELEASE_COMMIT_SHA: 'a'.repeat(40),
		RELEASE_CI_RUN_ID: '1234',
		RELEASE_DRY_RUN: 'false',
		GITHUB_REF: 'refs/heads/main'
	};
	const runGuard = (overrides) =>
		spawnSync('bash', ['-euc', command], {
			env: { ...process.env, ...baseEnv, ...overrides },
			encoding: 'utf8',
			timeout: 5000
		});
	for (const okMode of ['single:samarinda', 'single:berau', 'single-pages:9999']) {
		const r = runGuard({ BRANCH_PRODUCTION_CANDIDATE: okMode });
		assert.equal(r.status, 0, `${okMode}: ${r.stderr}`);
	}
	for (const badOverrides of [
		{ BRANCH_PRODUCTION_CANDIDATE: 'single:balikpapan' },
		{ BRANCH_PRODUCTION_CANDIDATE: 'single:all' },
		{ BRANCH_PRODUCTION_CANDIDATE: 'single-pages:1234' },
		{ BRANCH_PRODUCTION_CANDIDATE: 'single-pages:abc' },
		{
			BRANCH_PRODUCTION_CANDIDATE: 'single:samarinda',
			RELEASE_SOURCE_REF: 'development',
			GITHUB_REF: 'refs/heads/development'
		}
	]) {
		const r = runGuard(badOverrides);
		assert.equal(r.status, 1, JSON.stringify(badOverrides));
	}

	assert.equal(selectSingleProductionBranch('single:samarinda'), 'samarinda');
	assert.equal(selectSingleProductionBranch('single:berau'), 'berau');
	for (const bad of ['single:balikpapan', 'refresh', ''])
		assert.throws(() => selectSingleProductionBranch(bad));

	assert.deepEqual(watchedProductionTargets('all'), {
		workers: ['samarinda', 'balikpapan', 'berau'],
		watchPages: false
	});
	assert.deepEqual(watchedProductionTargets('single:samarinda'), {
		workers: ['balikpapan', 'berau'],
		watchPages: true
	});
	assert.deepEqual(watchedProductionTargets('single:berau'), {
		workers: ['samarinda', 'balikpapan'],
		watchPages: true
	});
	assert.throws(() => watchedProductionTargets('single:balikpapan'));

	const branches = ['samarinda', 'balikpapan', 'berau'];
	const backends = Object.fromEntries(
		branches.map((branch, index) => [
			branch,
			{
				name: `zpos-${branch}-staging`,
				subdomain: branch,
				accountId: String(index + 1).repeat(32),
				databaseId: `${String(index + 1).repeat(8)}-1111-4111-8111-111111111111`
			}
		])
	);
	const inventory = {
		gateway: { ...backends.samarinda, name: 'zpos-gateway-staging' },
		backends
	};
	const liveConfig = read('wrangler.pages.jsonc');
	const smd = buildSingleProductionBackendConfig({
		inventory,
		branch: 'samarinda',
		destination: { name: 'zatiaraspos-samarinda', id: 'aaaaaaaa-1111-4111-8111-111111111111' },
		main: '/fixture/worker.mjs',
		publicAssets: '/fixture/assets',
		liveConfig
	});
	assert.equal(smd.worker.name, 'zatiaraspos-samarinda-candidate');
	assert.equal(smd.worker.vars.BRANCH_ACCOUNT_IDENTITY, 'samarinda');
	assert.equal(smd.worker.vars.BRANCH_CUTOVER_STATE, 'open');
	assert.equal(smd.worker.d1_databases.length, 1);
	assert.throws(() =>
		buildSingleProductionBackendConfig({
			inventory,
			branch: 'balikpapan',
			destination: { name: 'zatiaraspos-balikpapan', id: 'bbbbbbbb-1111-4111-8111-111111111111' },
			main: '/fixture/worker.mjs',
			publicAssets: '/fixture/assets',
			liveConfig
		})
	);
	const gw = buildProductionPagesGatewayConfig({ inventory, publicAssets: '/fixture/assets' });
	assert.equal(gw.account_id, backends.samarinda.accountId);
	assert.equal(gw.localBackendService, 'zatiaraspos-samarinda-candidate');
	assert.equal(Object.keys(gw.backendOrigins).length, 3);
});
