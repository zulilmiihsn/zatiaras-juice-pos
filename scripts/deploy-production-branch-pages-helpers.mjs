import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { legacyProductionOrigin } from './branch-production-candidate-config.mjs';
import { applicationEntrypoint, waitForPublicPagesAssets } from './pages-release-assets.mjs';
import { MANIFEST_PATH, readManifest } from './preflight-release.mjs';

export const CONNECTION_PATH = '/internal/cutover/connection';
export const LIVE_PATH = '/internal/release/readiness';
export const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export async function readRollingPhase({ rollingPhase, sha }) {
	if (!rollingPhase) return null;
	const dir = process.env.ZPOS_ROLLING_DIRECTORY;
	const previous = process.env.ZPOS_ROLLING_PREVIOUS_SHA;
	assert.ok(dir);
	assert.match(previous ?? '', /^[a-f0-9]{40}$/);
	assert.notEqual(previous, sha);
	const attempt = `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
	assert.match(attempt, /^\d{1,16}-\d{1,4}$/);
	const checkout = join(dir, 'previous');
	const before = readManifest(join(checkout, MANIFEST_PATH));
	const next = readManifest();
	assert.equal(before.commit_sha, previous);
	assert.equal(next.commit_sha, sha);
	const previousEntry = applicationEntrypoint(before.files);
	const nextEntry = applicationEntrypoint(next.files);
	assert.notEqual(previousEntry, nextEntry, 'Rilis rolling memerlukan dua build klien berbeda');
	const state = join(dir, 'pages-prepared.json');
	const preparation = rollingPhase === 'finish' ? JSON.parse(await readFile(state, 'utf8')) : null;
	if (preparation) {
		assert.equal(preparation.previous, previous);
		assert.equal(preparation.candidate, sha);
		assert.equal(preparation.attempt, attempt);
		assert.match(preparation.id, UUID_PATTERN);
		assert.ok(
			Array.isArray(preparation.previousLogin) && preparation.previousLogin.includes(previousEntry)
		);
	}
	return {
		phase: rollingPhase,
		checkout,
		previous,
		before,
		next,
		previousEntry,
		nextEntry,
		state,
		preparation,
		attempt,
		marker: `zpos-rolling-${rollingPhase} ${attempt}`
	};
}

export function createPagesCloudClient({ staging, name }) {
	async function cloud(branch, path, method = 'GET') {
		const credential = process.env[`BRANCH_CF_TOKEN_${branch.toUpperCase()}`];
		assert.ok(credential, `Token ${branch} tidak tersedia`);
		const origin = `https://api.cloudflare.com/client/v4/accounts/${staging.backends[branch].account_id}`;
		const response = await fetch(`${origin}/${path}`, {
			method,
			headers: { authorization: `Bearer ${credential}` },
			redirect: 'error',
			signal: AbortSignal.timeout(12_000)
		});
		const result = await response.json();
		if (!response.ok || !result.success) {
			const codes = result.errors
				?.map(({ code }) => code)
				.filter(Number.isSafeInteger)
				.join(',');
			throw Error(`${branch}: Cloudflare HTTP ${response.status}; kode ${codes || '-'}`);
		}
		return result.result;
	}

	async function canonical() {
		const project = await cloud('samarinda', `pages/projects/${name}`);
		assert.equal(project.name, name);
		assert.equal(project.subdomain, new URL(legacyProductionOrigin).hostname);
		assert.equal(project.production_branch, 'main');
		const deployment = project.canonical_deployment;
		assert.match(deployment?.id ?? '', UUID_PATTERN);
		assert.equal(deployment.environment, 'production');
		assert.equal(deployment.deployment_trigger?.metadata?.branch, 'main');
		return deployment;
	}

	return { cloud, canonical };
}

export function fetchPagesOrigin(path, init, origin = legacyProductionOrigin) {
	return fetch(new URL(path, origin), {
		...init,
		redirect: 'manual',
		signal: AbortSignal.timeout(11_000)
	});
}

export async function verifyPagesGate(kind) {
	const response = await fetchPagesOrigin('/login');
	if (kind === 'open') {
		const matched =
			response.status === 200 &&
			response.headers.get('x-zpos-gateway') === 'branch-open' &&
			(response.headers.get('content-type') ?? '').startsWith('text/html') &&
			/Masuk untuk memulai sesi kasir/.test(await response.text());
		if (!response.bodyUsed) await response.body?.cancel();
		return matched;
	}
	const matched =
		response.status === 503 &&
		response.headers.get('cache-control') === 'no-store' &&
		response.headers.get('x-zpos-gateway') === (kind === 'new' ? 'branch-paused' : null) &&
		(await response.json().catch(() => null))?.message === 'Kasir sedang dalam pemeliharaan';
	if (!response.bodyUsed) await response.body?.cancel();
	return matched;
}

export async function waitPagesGate({ kind, expectedId, canonical }) {
	for (const delay of [0, 2000, 4000, 8000, 16000]) {
		if (delay) await sleep(delay);
		try {
			if ((await canonical()).id === expectedId && (await verifyPagesGate(kind))) return;
		} catch {
			// Pages API visibility and edge propagation can lag the completed upload.
		}
	}
	throw Error(`Status URL kasir belum terverifikasi (${kind})`);
}

export async function verifyDeployedPagesGateway({
	serveOpen,
	assetHashes,
	canonical,
	activeId,
	loginEntry,
	probeKey,
	branches
}) {
	if (serveOpen) {
		await waitForPublicPagesAssets(
			fetchPagesOrigin,
			assetHashes,
			async () => (await canonical()).id === activeId,
			{ expectedLoginEntry: loginEntry }
		);
		console.log(
			`${assetHashes.size} aset entry login dari backend cocok dengan aset publik Pages.`
		);
		const blocked = await fetchPagesOrigin(CONNECTION_PATH + '?branch=samarinda', {
			headers: { 'x-zpos-cutover-probe': probeKey }
		});
		assert.equal(blocked.status, 404, 'Probe tertutup tidak boleh aktif pada gateway publik');
		await blocked.body?.cancel();
		const csrf = await fetchPagesOrigin('/api/csrf');
		assert.equal(csrf.status, 200);
		const data = await csrf.json();
		assert.ok(typeof data?.token === 'string' && data.token.length > 0, 'CSRF publik belum siap');
		const invalidBranch = await fetchPagesOrigin('/api/veriflogin', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ branch: 'not-a-branch' })
		});
		assert.equal(
			invalidBranch.status,
			400,
			'Login cabang tidak dikenal harus ditolak sebelum relay'
		);
		await invalidBranch.body?.cancel();
		console.log(
			'URL kasir terbuka, login dan CSRF terverifikasi; tidak membuat transaksi produksi.'
		);
		return;
	}
	for (const branch of branches) {
		const denied = await fetchPagesOrigin('/api/veriflogin', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ branch })
		});
		assert.equal(denied.status, 503);
		assert.equal(denied.headers.get('x-zpos-gateway'), 'branch-paused');
		await denied.body?.cancel();
		const path = `${CONNECTION_PATH}?${new URLSearchParams({ branch })}`;
		assert.equal((await fetchPagesOrigin(path)).status, 404, 'Probe tanpa otorisasi harus ditolak');
		const proof = await fetchPagesOrigin(path, { headers: { 'x-zpos-cutover-probe': probeKey } });
		assert.equal(proof.status, 204, `${branch}: Pages belum mencapai backend tertutup`);
		assert.equal(proof.headers.get('cache-control'), 'no-store');
		console.log(`${branch}: rute Pages produksi ke D1/R2 terverifikasi, login tetap ditolak`);
	}
}
