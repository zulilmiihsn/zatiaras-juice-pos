import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';

const {
	GITHUB_ACTIONS,
	GITHUB_REF,
	GITHUB_REPOSITORY,
	GITHUB_ENV,
	RUNNER_TEMP,
	RELEASE_COMMIT_SHA,
	RELEASE_CI_RUN_ID,
	BRANCH_ROUTE_DRILL,
	BACKEND_MODE
} = process.env;
const branch = 'main';
assert.equal(GITHUB_ACTIONS, 'true');
assert.equal(GITHUB_REF, `refs/heads/${branch}`);
assert.match(GITHUB_REPOSITORY ?? '', /^[\w.-]+\/[\w.-]+$/);
assert.match(RELEASE_COMMIT_SHA ?? '', /^[a-f0-9]{40}$/);
assert.ok(GITHUB_ENV && RUNNER_TEMP);
const productionRolling = BACKEND_MODE?.startsWith('rolling:');
const singlePages = BACKEND_MODE?.startsWith('single-pages:');
const mode = productionRolling || singlePages ? BACKEND_MODE : BRANCH_ROUTE_DRILL;
const selection = (
	productionRolling
		? /^rolling:(\d{1,16}):(\d{1,16})$/
		: singlePages
			? /^single-pages:(\d{1,16})$/
			: /^rolling:(\d{1,16})$/
).exec(mode ?? '');
assert.ok(selection, 'Mode latihan rolling tidak valid');
const [, previousCi, stagingRun] = selection;
assert.notEqual(previousCi, RELEASE_CI_RUN_ID);
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', timeout: 60_000 }).trim();
const run = (id) => JSON.parse(gh('api', `repos/${GITHUB_REPOSITORY}/actions/runs/${id}`));
function download(id, name, target) {
	gh(
		'run',
		'download',
		id,
		'--repo',
		GITHUB_REPOSITORY,
		'--name',
		name,
		'--dir',
		join(RUNNER_TEMP, target)
	);
}
const previous = run(previousCi);
assert.ok(
	previous.head_branch === branch ||
		(singlePages && previous.head_branch === 'release/branch-account-staging'),
	'Branch baseline CI tidak diizinkan'
);
assert.equal(previous.path, '.github/workflows/ci.yml');
assert.equal(previous.event, 'push');
assert.equal(previous.head_repository?.full_name, GITHUB_REPOSITORY);
assert.equal(previous.conclusion, 'success');
assert.match(previous.head_sha, /^[a-f0-9]{40}$/);
assert.notEqual(previous.head_sha, RELEASE_COMMIT_SHA);
if (productionRolling) {
	const staging = run(stagingRun);
	assert.equal(staging.path, '.github/workflows/deploy.yml');
	assert.equal(staging.event, 'workflow_dispatch');
	assert.equal(staging.head_branch, branch);
	assert.equal(staging.head_sha, RELEASE_COMMIT_SHA);
	assert.equal(staging.conclusion, 'success');
	download(stagingRun, `rolling-staging-proof-${RELEASE_COMMIT_SHA}`, 'zpos-rolling-proof');
}
download(
	previousCi,
	`release-${previous.head_sha}`,
	productionRolling || singlePages
		? 'zpos-rolling-previous-release'
		: 'zpos-staging-previous-release'
);
const key =
	productionRolling || singlePages
		? 'ZPOS_ROLLING_PREVIOUS_SHA'
		: 'ZPOS_STAGING_ROLLING_PREVIOUS_SHA';
await appendFile(GITHUB_ENV, `${key}=${previous.head_sha}\n`);
