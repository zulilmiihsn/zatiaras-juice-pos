// Separate read-only step: the promotion process never receives sibling credentials.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildBranchStagingConfigs } from './branch-account-staging-config.mjs';
import { selectedBackend } from './drill-single-staging-worker.mjs';
import { soleWorkerVersion } from './rolling-worker-versions.mjs';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
const configs = buildBranchStagingConfigs({
	...JSON.parse(process.env.BRANCH_STAGING_INVENTORY),
	main: 'unused',
	publicAssets: 'unused',
	storageMain: 'unused'
});
const { branch } = selectedBackend(process.env.STAGING_DRILL_MODE, configs);
const versions = {};
for (const [sibling, cfg] of Object.entries(configs.backends)) {
	if (sibling === branch) continue;
	const token = process.env[`BRANCH_CF_TOKEN_${sibling.toUpperCase()}`];
	assert.ok(token);
	const r = await fetch(
		`https://api.cloudflare.com/client/v4/accounts/${cfg.account_id}/workers/scripts/${cfg.name}/deployments`,
		{
			redirect: 'error',
			headers: { authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(12000)
		}
	);
	const j = await r.json();
	assert.ok(r.ok && j.success);
	versions[sibling] = {
		version: soleWorkerVersion(j.result),
		deployment: j.result.deployments[0].id
	};
	assert.ok(versions[sibling].deployment);
}
const file = join(process.env.RUNNER_TEMP, 'single-staging-siblings.json');
if (process.argv[2] === 'before')
	await writeFile(file, JSON.stringify(versions), { flag: 'wx', mode: 0o600 });
else {
	assert.equal(process.argv[2], 'after');
	assert.deepEqual(versions, JSON.parse(await readFile(file, 'utf8')));
	console.log(
		'Deployment dan versi Worker kedua cabang staging lainnya tetap: ' +
			Object.keys(versions).join(', ')
	);
}
