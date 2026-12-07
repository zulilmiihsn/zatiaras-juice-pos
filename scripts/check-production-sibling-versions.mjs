// Separate read-only observer: records unaffected production Workers (always including Balikpapan)
// and Pages canonical deployment ID before and after a single-branch or dual-asset Pages deploy.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBranchStagingConfigs } from './branch-account-staging-config.mjs';
import { soleWorkerVersion } from './rolling-worker-versions.mjs';

export function watchedProductionTargets(mode) {
	if (mode === 'all') return { workers: ['samarinda', 'balikpapan', 'berau'], watchPages: false };
	if (mode === 'single:samarinda') return { workers: ['balikpapan', 'berau'], watchPages: true };
	if (mode === 'single:berau') return { workers: ['samarinda', 'balikpapan'], watchPages: true };
	throw Error(`Mode observasi produksi tidak valid: ${mode}`);
}

async function main() {
	assert.equal(process.env.GITHUB_ACTIONS, 'true');
	assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
	const mode = process.argv[2];
	const phase = process.argv[3];
	assert.ok(phase === 'before' || phase === 'after');
	const { workers, watchPages } = watchedProductionTargets(mode);
	const configs = buildBranchStagingConfigs({
		...JSON.parse(process.env.BRANCH_STAGING_INVENTORY ?? '{}'),
		main: 'unused',
		publicAssets: 'unused',
		storageMain: 'unused'
	});
	const snapshot = { workers: {}, pagesDeploymentId: null };
	for (const branch of workers) {
		const token = process.env[`BRANCH_CF_TOKEN_${branch.toUpperCase()}`];
		assert.ok(token, `Token observasi ${branch} tidak tersedia`);
		const workerName = `zatiaraspos-${branch}-candidate`;
		const accountId = configs.backends[branch].account_id;
		const r = await fetch(
			`https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${workerName}/deployments`,
			{
				redirect: 'error',
				headers: { authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(12_000)
			}
		);
		const j = await r.json();
		assert.ok(r.ok && j.success, `${branch}: pembacaan versi Worker gagal (HTTP ${r.status})`);
		snapshot.workers[branch] = {
			worker: workerName,
			version: soleWorkerVersion(j.result),
			deployment: j.result.deployments[0].id
		};
		assert.ok(snapshot.workers[branch].deployment);
	}
	if (watchPages) {
		const token = process.env.BRANCH_CF_TOKEN_SAMARINDA;
		assert.ok(token, 'Token observasi Pages tidak tersedia');
		const r = await fetch(
			`https://api.cloudflare.com/client/v4/accounts/${configs.gateway.account_id}/pages/projects/zatiaraspos`,
			{
				redirect: 'error',
				headers: { authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(12_000)
			}
		);
		const j = await r.json();
		assert.ok(r.ok && j.success, `Pembacaan Pages gagal (HTTP ${r.status})`);
		snapshot.pagesDeploymentId = j.result?.canonical_deployment?.id ?? null;
		assert.match(snapshot.pagesDeploymentId ?? '', /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
	}
	const file = join(process.env.RUNNER_TEMP, 'prod-sibling-snapshot.json');
	if (phase === 'before') {
		await writeFile(file, JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 });
		console.log(
			`Snapshot baseline dicatat untuk: ${workers.join(', ')}${watchPages ? ' + Pages' : ''}`
		);
	} else {
		assert.deepEqual(snapshot, JSON.parse(await readFile(file, 'utf8')));
		console.log(
			`Terverifikasi tidak berubah: ${workers.join(', ')}${watchPages ? ' + Pages' : ''}`
		);
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
