import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { legacyProductionOrigin } from './branch-production-candidate-config.mjs';
import { immutablePageAssets } from './pages-release-assets.mjs';

export function createCandidateCloudClient({ staging, tokens }) {
	return async function cloud(branch, path, sql) {
		assert.ok(tokens[branch], `Token kandidat ${branch} tidak tersedia`);
		const url = `https://api.cloudflare.com/client/v4/accounts/${staging.backends[branch].account_id}/${path}`;
		const response = await fetch(url, {
			method: sql ? 'POST' : 'GET',
			headers: { authorization: `Bearer ${tokens[branch]}`, 'content-type': 'application/json' },
			body: sql ? JSON.stringify({ sql }) : undefined,
			signal: AbortSignal.timeout(12_000)
		});
		const data = await response.json();
		if (!response.ok || !data.success)
			throw Error(
				`${branch}: verifikasi kandidat HTTP ${response.status}; kode ${
					data.errors
						?.map(({ code }) => code)
						.filter(Number.isSafeInteger)
						.join(',') || '-'
				}`
			);
		return data.result;
	};
}

export async function assertCandidateGatewayState({
	refreshLive,
	prepareOperational,
	branches,
	cloud,
	derive
}) {
	const response = await fetch(`${legacyProductionOrigin}/login`, {
		redirect: 'error',
		signal: AbortSignal.timeout(12_000)
	});
	if (refreshLive) {
		await response.body?.cancel();
		assert.equal(response.status, 200);
		assert.equal(response.headers.get('x-zpos-gateway'), 'branch-open');
		return;
	}
	assert.equal(response.status, 503);
	assert.equal((await response.json()).message, 'Kasir sedang dalam pemeliharaan');
	if (prepareOperational) {
		assert.equal(response.headers.get('x-zpos-gateway'), 'branch-paused');
		const project = await cloud('samarinda', 'pages/projects/zatiaraspos');
		assert.equal(project.subdomain, new URL(legacyProductionOrigin).hostname);
		assert.equal(project.canonical_deployment?.environment, 'production');
		const sha = project.canonical_deployment?.deployment_trigger?.metadata?.commit_hash;
		assert.match(sha ?? '', /^[a-f0-9]{40}$/);
		for (const branch of branches) {
			const probe = await fetch(
				`${legacyProductionOrigin}/internal/cutover/connection?${new URLSearchParams({ branch })}`,
				{
					headers: { 'x-zpos-cutover-probe': derive(`candidate-pages-probe:${sha}`) },
					redirect: 'error',
					signal: AbortSignal.timeout(14_000)
				}
			);
			await probe.body?.cancel();
			assert.equal(probe.status, 204, `${branch}: rute privat Pages belum siap`);
		}
	}
}

export async function verifyExistingCandidateWorkers({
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
}) {
	// Never overwrite a worker outside this setup, even when the name is identical.
	for (const [branch, worker] of workers) {
		const list = await cloud(branch, 'workers/scripts');
		if (!list.some(({ id }) => id === worker.name)) {
			assert.ok(!connectPaused, `${worker.name}: kandidat tertutup belum ada`);
			continue;
		}
		const settings = await cloud(branch, `workers/scripts/${worker.name}/settings`);
		const vars = new Map(
			settings.bindings
				?.filter(({ type }) => type === 'plain_text')
				.map(({ name, text }) => [name, text])
		);
		const previousOrigin = vars.get('BRANCH_PUBLIC_ORIGIN');
		const candidate =
			vars.get('BRANCH_PRODUCTION_CANDIDATE') === 'yes' &&
			vars.get('BRANCH_CUTOVER_STATE') === 'paused';
		const alreadyServing =
			serveOperational &&
			vars.get('BRANCH_PRODUCTION_CANDIDATE') === 'no' &&
			vars.get('BRANCH_CUTOVER_STATE') === 'open';
		assert.ok(
			(refreshLive ? alreadyServing : candidate || alreadyServing) &&
				vars.get('BRANCH_ACCOUNT_MODE') === worker.vars.BRANCH_ACCOUNT_MODE &&
				vars.get('BRANCH_ACCOUNT_IDENTITY') === worker.vars.BRANCH_ACCOUNT_IDENTITY &&
				(prepareOperational
					? vars.get('BRANCH_CONNECTION_PROBE') === 'yes' &&
						previousOrigin === legacyProductionOrigin
					: vars.get('BRANCH_OPERATIONAL_READY') !== 'yes') &&
				(!(activateClosed || serveOperational) || vars.get('BRANCH_OPERATIONAL_READY') === 'yes') &&
				(previousOrigin === worker.vars.BRANCH_PUBLIC_ORIGIN ||
					(connectPaused && previousOrigin === config.gateway.vars.BRANCH_PUBLIC_ORIGIN)),
			`${worker.name}: resource yang sudah ada bukan kandidat yang cocok`
		);
		if (refreshLive) {
			const bindings = settings.bindings ?? [];
			for (const [name, text] of Object.entries(worker.vars)) assert.equal(vars.get(name), text);
			const [db] = worker.d1_databases;
			assert.deepEqual(
				bindings.filter((x) => x.type === 'd1').map((x) => [x.name, x.id]),
				[[db.binding, db.database_id]]
			);
			assert.deepEqual(
				bindings
					.filter((x) => x.type === 'durable_object_namespace')
					.map((x) => [x.name, x.class_name])
					.sort(),
				worker.durable_objects.bindings.map((x) => [x.name, x.class_name]).sort()
			);
			assert.deepEqual(
				bindings.filter((x) => x.type === 'service').map((x) => [x.name, x.service]),
				(worker.services ?? []).map((x) => [x.binding, x.service])
			);
			assert.ok(!bindings.some((x) => x.type === 'r2_bucket'));
			const version = await activeVersion(branch, worker.name);
			if (rolling) {
				const previous = await cloud(branch, `workers/scripts/${worker.name}/versions/${version}`);
				assert.equal(previous?.id, version);
				assert.equal(
					previous?.annotations?.['workers/tag'],
					process.env.ZPOS_ROLLING_PREVIOUS_SHA,
					`${branch}: Worker baseline belum terverifikasi; gunakan refresh shift tertutup terlebih dahulu`
				);
			}
			previousVersions.set(branch, version);
			await appendFile(
				process.env.GITHUB_STEP_SUMMARY,
				`- ${worker.name}: versi rollback \`${version}\` (Worker saja; jangan pulihkan D1).\n`
			);
		}
	}
}

export async function verifyHttpStatus(url, expected, headers, isPaused) {
	let status;
	for (const delay of [0, 2000, 4000, 8000, 16000]) {
		if (delay) await sleep(delay);
		const response = await fetch(url, {
			headers,
			redirect: 'manual',
			signal: AbortSignal.timeout(10_000)
		});
		status = response.status;
		const matches = status === expected && (isPaused ? await isPaused(response) : true);
		if (!response.bodyUsed) await response.body?.cancel();
		if (matches) return;
	}
	throw Error(`Kandidat tidak terverifikasi: HTTP ${status}, diharapkan ${expected}`);
}

export async function verifyCandidateBranch({
	branch,
	expectedEntry,
	config,
	derive,
	serveOperational,
	connectPaused,
	rolling,
	prepareOperational,
	refreshLive
}) {
	const secret = derive(`candidate-relay:${branch}`);
	const host = config.gateway.vars[`BRANCH_ORIGIN_${branch.toUpperCase()}`];
	const relayHeaders = { 'x-zatiaras-relay-key': secret, 'x-zatiaras-relay-branch': branch };
	await verifyHttpStatus(`${host}/login`, 401);
	await verifyHttpStatus(
		`${host}/login`,
		serveOperational ? 200 : 503,
		relayHeaders,
		serveOperational
			? async (response) => {
					const html = await response.text();
					return (
						/Masuk untuk memulai sesi kasir/.test(html) &&
						(!expectedEntry || immutablePageAssets(html).includes(expectedEntry))
					);
				}
			: (response) => response.headers.get('x-zpos-candidate') === 'paused'
	);
	if (connectPaused) {
		const probe = `${host}${rolling ? '/internal/release/readiness' : '/internal/cutover/connection'}`;
		await verifyHttpStatus(probe, 401);
		await verifyHttpStatus(
			probe,
			204,
			relayHeaders,
			prepareOperational
				? (response) => {
						const state = response.headers.get('x-zpos-coordinator-shift');
						return (
							response.headers.get(
								rolling ? 'x-zpos-live-refresh-ready' : 'x-zpos-operational-ready'
							) === 'yes' &&
							(!serveOperational || state === 'closed' || (rolling && state === 'open'))
						);
					}
				: undefined
		);
		console.log(
			serveOperational
				? `${branch}: backend dan koordinator terverifikasi; gateway ${refreshLive ? 'tetap buka' : 'tetap dijeda'}`
				: prepareOperational
					? `${branch}: koordinator kosong, katalog bertanda tangan lolos, dan binding maintenance siap; kasir tetap tertutup`
					: `${branch}: D1 hasil impor dan relay R2 terhubung; trafik kasir ditolak`
		);
	} else console.log(`${branch}: backend kandidat menolak trafik; D1 tujuan kosong`);
}
