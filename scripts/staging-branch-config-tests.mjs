import assert from 'node:assert/strict';
import { test } from 'node:test';
import { STAGING_CONFIGS } from './staging.mjs';
import { selectedBackend } from './drill-single-staging-worker.mjs';
import { buildBranchStagingConfigs } from './branch-account-staging-config.mjs';
import { buildBranchProductionCandidateConfigs } from './branch-production-candidate-config.mjs';
import { production, productionIds, read } from './staging-test-helpers.mjs';

export async function registerStagingBranchConfigTests() {
	await test('staging configs never point at production resources', () => {
		for (const file of STAGING_CONFIGS) {
			const text = read(file);
			for (const id of productionIds)
				assert.ok(!text.includes(id), `${file} memuat ID D1 produksi`);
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
		assert.equal(
			configs.gateway.vars.BRANCH_PUBLIC_ORIGIN,
			'https://zatiaraspos-staging.pages.dev'
		);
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
				buildBranchStagingConfigs({
					...input,
					gateway: { ...input.gateway, name: 'zatiaraspos' }
				}),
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
}
