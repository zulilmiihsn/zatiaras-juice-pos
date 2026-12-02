import assert from 'node:assert/strict';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { STAGING_PAGES_PROJECT, STAGING_PUBLIC_ORIGIN } from './branch-account-staging-config.mjs';
import { wranglerPages } from './deploy-branch-worker-cli.mjs';

const deploymentBranch = 'main'; // Pages calls the stable hostname its production deployment, even for this staging-only project.
const delays = [0, 2000, 4000, 8000, 16000];

export async function deployBranchStagingPages({
	config,
	account,
	token,
	temporary,
	sha,
	previousSha,
	prepareGateway
}) {
	assert.equal(config.name, STAGING_PAGES_PROJECT);
	assert.match(account, /^[a-f0-9]{32}$/);
	assert.match(sha, /^[a-f0-9]{40}$/);
	const name = config.name;
	const base = `https://api.cloudflare.com/client/v4/accounts/${account}/pages/projects`;
	const projectPath = `/${name}`;
	async function api(path, payload) {
		const response = await fetch(base + path, {
			method: payload ? 'POST' : 'GET',
			headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
			body: payload ? JSON.stringify(payload) : undefined,
			signal: AbortSignal.timeout(12_000)
		});
		if (!payload && response.status === 404) {
			await response.body?.cancel();
			return null;
		}
		const data = await response.json();
		if (!response.ok || !data.success)
			throw new Error(
				`Pages staging: HTTP ${response.status}; kode ${
					data.errors
						?.map((e) => e.code)
						.filter(Number.isSafeInteger)
						.join(',') || '-'
				}`
			);
		return data.result;
	}
	function assertProject(project) {
		assert.equal(project?.name, name, 'Nama proyek Pages staging tidak cocok');
		assert.equal(project.subdomain, new URL(STAGING_PUBLIC_ORIGIN).hostname);
		assert.equal(project.production_branch, deploymentBranch);
		assert.ok(!project.source, 'Pages staging harus berupa proyek unggahan langsung');
	}

	const previous = await api(projectPath);
	if (previousSha) {
		assert.match(previousSha, /^[a-f0-9]{40}$/);
		assert.notEqual(previousSha, sha);
		const active = previous?.canonical_deployment;
		assert.ok(
			active?.id &&
				active.environment === 'production' &&
				active.deployment_trigger?.metadata?.branch === deploymentBranch &&
				active.deployment_trigger?.metadata?.commit_hash === previousSha,
			'Baseline rolling staging bukan versi aktif'
		);
		assertProject(previous);
		await prepareGateway();
		const after = await api(projectPath);
		assertProject(after);
		assert.equal(
			after.canonical_deployment?.id,
			active.id,
			'Pages staging berubah saat aset disiapkan'
		);
	}
	const project = previous ?? (await api('', { name, production_branch: deploymentBranch }));
	assertProject(project);

	const workdir = join(temporary, 'pages');
	const publicDir = join(workdir, 'public');
	await mkdir(publicDir, { recursive: true });
	await copyFile(resolve('staging/staging-gateway-pages.mjs'), join(publicDir, '_worker.js'));
	await writeFile(
		join(publicDir, 'index.html'),
		'<!doctype html><title>ZatiarasPOS Staging</title>'
	);
	await writeFile(
		join(publicDir, '_routes.json'),
		JSON.stringify({ version: 1, include: ['/*'], exclude: [] })
	);
	await writeFile(join(workdir, 'wrangler.jsonc'), JSON.stringify(config), { flag: 'wx' });

	// Publish the service entrypoint without moving the old URL before the first upload.
	if (!project.canonical_deployment) await prepareGateway();
	for (const delay of delays) {
		if (delay) await sleep(delay);
		try {
			wranglerPages(name, workdir, token, account, [
				'deploy',
				'public',
				'--project-name',
				name,
				'--branch',
				deploymentBranch,
				'--commit-hash',
				sha
			]);
			break;
		} catch (cause) {
			// A newly created project can take time to reach Wrangler; do not repeat an ambiguous upload.
			if (
				previous ||
				delay === delays.at(-1) ||
				!(cause instanceof Error) ||
				!cause.message.includes(`The Pages project "${name}" does not exist.`)
			)
				throw cause;
		}
	}
	for (const delay of delays) {
		if (delay) await sleep(delay);
		const current = await api(projectPath);
		if (!current) continue;
		assertProject(current);
		const active = current.canonical_deployment;
		if (
			active?.environment === 'production' &&
			active.deployment_trigger?.metadata?.commit_hash === sha
		)
			return;
	}
	throw new Error('SHA Pages staging belum aktif; Worker staging belum diubah.');
}
