import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildBranchStagingConfigs } from './branch-account-staging-config.mjs';
import { deployWorkerVersion, uploadWorkerVersion, wrangler } from './deploy-branch-worker-cli.mjs';
import { rolloutWorkerVersions, soleWorkerVersion } from './rolling-worker-versions.mjs';
import { exerciseRollingPages } from './test-fixtures/rolling-pages-staging.mjs';

const {
	GITHUB_ACTIONS,
	GITHUB_REF,
	GITHUB_RUN_ID,
	GITHUB_RUN_ATTEMPT,
	RUNNER_TEMP,
	RELEASE_COMMIT_SHA
} = process.env;
assert.equal(GITHUB_ACTIONS, 'true');
assert.equal(GITHUB_REF, 'refs/heads/release/branch-account-staging');
assert.match(GITHUB_RUN_ID ?? '', /^\d{1,16}$/);
assert.match(GITHUB_RUN_ATTEMPT ?? '', /^\d{1,4}$/);
assert.ok(RUNNER_TEMP);
assert.match(RELEASE_COMMIT_SHA ?? '', /^[a-f0-9]{40}$/);
const inventory = JSON.parse(process.env.BRANCH_STAGING_INVENTORY ?? '{}');
const { backends, gateway } = buildBranchStagingConfigs({
	...inventory,
	main: 'unused',
	storageMain: 'unused',
	publicAssets: 'unused'
});
assert.equal(gateway.name, 'zpos-gateway-staging');
assert.equal(gateway.account_id, backends.samarinda.account_id);
const suffix = `${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}`;
const fixture = (kind, branch) => {
	const name = `zpos-route-${kind}-${suffix}`;
	const account = backends[branch].account_id;
	const token = process.env[`BRANCH_CF_TOKEN_${branch.toUpperCase()}`];
	assert.ok(token, `Token staging ${branch} tidak tersedia`);
	return {
		name,
		branch,
		account,
		token,
		origin: `https://${name}.${inventory.backends[branch].subdomain}.workers.dev`
	};
};
const source = fixture('source', 'samarinda');
const target = fixture('target', 'balikpapan');
const router = fixture('gateway', 'samarinda');
const pendingCleanup = new Set();
const dir = await mkdtemp(join(RUNNER_TEMP, 'zpos-route-drill-'));

async function api(resource, method, path = '') {
	const response = await fetch(
		`https://api.cloudflare.com/client/v4/accounts/${resource.account}/workers/scripts${path}`,
		{
			method,
			headers: { authorization: `Bearer ${resource.token}` },
			signal: AbortSignal.timeout(12_000)
		}
	);
	const data = await response.json();
	if (method === 'DELETE' && response.status === 404) return null;
	if (!response.ok || !data.success)
		throw new Error(`${resource.name}: Workers API HTTP ${response.status}`);
	return data.result;
}
let configSequence = 0;
async function prepareConfig(resource, step) {
	const config = join(dir, `${resource.name}-${step}-${++configSequence}.json`);
	await writeFile(
		config,
		JSON.stringify({
			name: resource.name,
			account_id: resource.account,
			main: resolve('staging/cutover-route-fixture.mjs'),
			compatibility_date: '2026-06-29',
			workers_dev: true,
			preview_urls: false,
			vars: { CUTOVER_STEP: step, ...(step === 'cross-account' ? { TARGET: target.origin } : {}) },
			...(step === 'local' ? { services: [{ binding: 'LEGACY', service: source.name }] } : {})
		}),
		{ mode: 0o600, flag: 'wx' }
	);
	return config;
}
async function deploy(resource, step) {
	const config = await prepareConfig(resource, step);
	pendingCleanup.add(resource);
	wrangler(resource.name, config, resource.token, ['deploy']);
}
async function verify(resource, expected) {
	const observations = new Set();
	for (const delay of [0, 1000, 2000, 4000, 8000, 16000]) {
		if (delay) await sleep(delay);
		const response = await fetch(`${resource.origin}/probe`, {
			redirect: 'manual',
			signal: AbortSignal.timeout(8_000)
		});
		const step = response.headers.get('x-zpos-drill-step');
		const upstream = response.headers.get('x-zpos-drill-upstream');
		observations.add(
			[
				response.status,
				/^(source|target|paused|cross-account|local)$/.test(step ?? '') ? step : '-',
				/^(\d{3}|unexpected|fetch-failed)$/.test(upstream ?? '') ? upstream : '-'
			].join('/')
		);
		if (response.status === (expected === 'paused' ? 503 : 200)) {
			const body = await response.json().catch(() => null);
			if (body?.from === expected) return;
		} else {
			await response.body?.cancel();
		}
	}
	throw new Error(
		`${resource.name}: respons fixture ${expected} tidak terverifikasi; HTTP/step/upstream: ${[...observations].join(', ')}`
	);
}

const active = async (resource) =>
	soleWorkerVersion(await api(resource, 'GET', `/${resource.name}/deployments`));

async function exerciseWorkerRollback(assertPagesPrepared) {
	const routerVersion = await active(router);
	const plan = [];
	for (const [resource, oldStep, newStep] of [
		[source, 'source', 'target'],
		[target, 'target', 'source']
	]) {
		const before = await active(resource);
		const config = await prepareConfig(resource, newStep);
		const next = await uploadWorkerVersion(
			resource.name,
			config,
			resource.token,
			RELEASE_COMMIT_SHA
		);
		plan.push({ resource, config, branch: resource.branch, before, next, oldStep, newStep });
	}
	const failedProbe = new Error('Fixture: probe cabang kedua sengaja ditolak');
	const observations = [];
	await assert.rejects(
		rolloutWorkerVersions(plan, {
			active: ({ resource }) => active(resource),
			promote: ({ resource, config, before, next }, to) =>
				deployWorkerVersion(resource.name, config, resource.token, {
					from: to === next ? before : next,
					to,
					active: () => active(resource)
				}),
			verify: async (planned, version) => {
				const changing = version === planned.next;
				const step = changing ? planned.newStep : planned.oldStep;
				await verify(planned.resource, step);
				if (planned.resource === source) await verify(router, step);
				await assertPagesPrepared();
				observations.push(`${planned.branch}:${changing ? 'next' : 'old'}`);
				if (planned.resource === target && changing) throw failedProbe;
			}
		}),
		(error) => error === failedProbe
	);
	assert.deepEqual(observations, [
		'samarinda:next',
		'balikpapan:next',
		'balikpapan:old',
		'samarinda:old'
	]);
	for (const planned of plan) assert.equal(await active(planned.resource), planned.before);
	assert.equal(await active(router), routerVersion);
	console.log(
		'Fixture Worker: gagal di cabang kedua, kedua versi awal terverifikasi, router tidak diganti.'
	);
}

const failures = [];
try {
	// Do not overwrite a pre-existing resource even if it coincidentally uses our reserved name.
	for (const resource of [source, target, router]) {
		const list = await api(resource, 'GET');
		assert.ok(
			Array.isArray(list) && !list.some(({ id }) => id === resource.name),
			`${resource.name}: nama fixture tidak tersedia`
		);
	}
	await deploy(source, 'source');
	await deploy(target, 'target');
	await verify(target, 'target');
	for (const [step, expected] of [
		['local', 'source'],
		['paused', 'paused'],
		['cross-account', 'target'],
		['paused', 'paused'],
		['local', 'source']
	]) {
		await deploy(router, step);
		await verify(router, expected);
		console.log(`Balikpapan fixture: ${step} → ${expected} terverifikasi`);
	}
	await exerciseRollingPages(
		{
			name: `zpos-route-pages-${suffix}-${randomBytes(4).toString('hex')}`,
			account: source.account,
			token: source.token,
			dir
		},
		exerciseWorkerRollback
	);
} catch (error) {
	failures.push(error);
} finally {
	// The temporary gateway can hold a service binding to the source worker.
	for (const resource of [router, target, source]) {
		if (!pendingCleanup.has(resource)) continue;
		try {
			await api(resource, 'DELETE', `/${resource.name}`);
			console.log(`${resource.name}: fixture dibersihkan`);
		} catch (error) {
			failures.push(error);
		}
	}
	await rm(dir, { recursive: true, force: true }).catch((error) => failures.push(error));
}
if (failures.length)
	throw new AggregateError(failures, 'Latihan routing atau cleanup belum lengkap');
