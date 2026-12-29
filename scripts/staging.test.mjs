import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rolloutWorkerVersions, soleWorkerVersion } from './rolling-worker-versions.mjs';
import { exerciseRollingPages } from './test-fixtures/rolling-pages-staging.mjs';
import { assertRollingReleaseEvidence } from './production-rolling-evidence.mjs';
import { wrangler } from './deploy-branch-worker-cli.mjs';
import { assertReleaseMigrationLedger, sha256Hex } from './preflight-release.mjs';
import { deployGuard, read, runDeployGuard } from './staging-test-helpers.mjs';
import { registerStagingPagesTests } from './staging-pages-tests.mjs';
import { registerStagingBranchConfigTests } from './staging-branch-config-tests.mjs';
import { registerStagingReleaseConfigTests } from './staging-release-config-tests.mjs';

test('Deploy stays within the GitHub manual dispatch input limit', () => {
	const workflow = read('.github/workflows/deploy.yml');
	// This workflow has one dispatch trigger. Count only its top-level inputs.
	const dispatch = workflow.match(/^ {4}inputs:\r?\n([\s\S]*?)(?=^env:)/m)?.[1];
	assert.ok(dispatch);
	const verification = read('.github/workflows/verify-release.yml');
	assert.match(workflow, /uses: \.\/\.github\/workflows\/verify-release\.yml/);
	assert.match(workflow, /needs: \[verify\]/);
	for (const [, key] of dispatch.matchAll(/^ {6}(\w+):/gm)) {
		assert.ok(
			workflow.includes(key + ': ${{ inputs.' + key + ' }}'),
			'missing release input: ' + key
		);
		assert.ok(verification.includes('      ' + key + ':'), 'missing verifier input: ' + key);
	}
	const fields = [...dispatch.matchAll(/^ {6}[\w-]+:\s*$/gm)];
	assert.ok(
		fields.length > 0 && fields.length <= 25,
		`GitHub dispatch tidak menerima ${fields.length} input`
	);
});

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
	const runGuard = (overrides) => runDeployGuard(command, { ...current, ...overrides });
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
		runDeployGuard(`${gh}\n${command}`, {
			RELEASE_SOURCE_REF: sourceBranch,
			RELEASE_COMMIT_SHA: sha,
			RELEASE_CI_RUN_ID: '1234',
			GITHUB_REPOSITORY: 'owner/repo',
			CI_BRANCH: ciBranch,
			CI_REPO: ciRepo,
			CI_EVENT: ciEvent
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
	const fetchMock = t.mock.method(globalThis, 'fetch', async (_url, { method }) => {
		assert.equal(method, 'GET');
		return Response.json({ success: true, result: { name: 'existing fixture' } });
	});
	const exerciseWorkers = () =>
		assert.fail('Cannot change Workers without an isolated Pages project');
	const options = { account: '1'.repeat(32), token: 'synthetic-placeholder', dir: '.' };
	await assert.rejects(
		exerciseRollingPages({ ...options, name: 'zatiaraspos-staging' }, exerciseWorkers)
	);
	assert.equal(fetchMock.mock.callCount(), 0);
	await assert.rejects(
		exerciseRollingPages({ ...options, name: 'zpos-route-pages-1234-1-01234567' }, exerciseWorkers),
		/nama fixture sudah digunakan/
	);
	assert.equal(fetchMock.mock.callCount(), 1);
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

await registerStagingPagesTests();
await registerStagingBranchConfigTests();
await registerStagingReleaseConfigTests();
