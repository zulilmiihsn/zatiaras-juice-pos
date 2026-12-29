import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	applyDatabaseIds,
	missingStagingIds,
	STAGING_CONFIGS,
	STAGING_DATABASES
} from './staging.mjs';
import { selectSingleProductionBranch } from './deploy-single-production-worker.mjs';
import { watchedProductionTargets } from './check-production-sibling-versions.mjs';
import {
	buildProductionPagesGatewayConfig,
	buildSingleProductionBackendConfig
} from './branch-production-candidate-config.mjs';
import { checkActiveBranchBackupReadiness } from './check-active-branch-backup-readiness.mjs';
import { deployGuard, read, runDeployGuard } from './staging-test-helpers.mjs';

export async function registerStagingReleaseConfigTests() {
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
		const inventory = {
			gateway: { ...backends.samarinda, name: 'zpos-gateway-staging' },
			backends
		};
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
		const runGuard = (overrides) => runDeployGuard(command, { ...baseEnv, ...overrides });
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
				destination: {
					name: 'zatiaraspos-balikpapan',
					id: 'bbbbbbbb-1111-4111-8111-111111111111'
				},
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
}
