import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
	ARTIFACT_ROOT,
	MANIFEST_PATH,
	MANIFEST_SCHEMA,
	RUNTIME_ROOTS,
	readManifest
} from './preflight-release.mjs';
import { verifyBuiltSnapshot } from './test-fixtures/compiled-browser.mjs';
import { bundleProductionPages } from './bundle-production-pages.mjs';

const sha = /^[a-f0-9]{40}$/;

export function assertRollingReleaseEvidence(before, next, proof, { previous, candidate }) {
	assert.match(previous ?? '', sha);
	assert.match(candidate ?? '', sha);
	assert.notEqual(previous, candidate);
	for (const [manifest, expected] of [
		[before, previous],
		[next, candidate]
	]) {
		assert.equal(manifest.schema, MANIFEST_SCHEMA);
		assert.equal(manifest.commit_sha, expected);
		assert.equal(manifest.artifact_root, ARTIFACT_ROOT);
		assert.ok(Object.keys(manifest.config_checksums).length > 0);
		assert.ok(Object.keys(manifest.migration_checksums).length > 0);
	}
	assert.deepEqual(
		before.config_checksums,
		next.config_checksums,
		'Rilis rolling tidak boleh mengubah konfigurasi'
	);
	assert.deepEqual(
		before.migration_checksums,
		next.migration_checksums,
		'Rilis rolling tidak boleh mengubah skema'
	);
	assert.deepEqual(
		proof,
		{ schema: 1, target: 'branch-account-staging', previous, candidate },
		'Latihan rolling staging harus memakai pasangan versi yang sama'
	);
}

function git(args, reason) {
	const result = spawnSync('git', ['-c', 'core.longpaths=true', ...args], {
		encoding: 'utf8',
		timeout: 45_000
	});
	if (result.error) throw result.error;
	assert.equal(result.status, 0, reason);
}

/** Use the previous release's source/SSR/metadata, not a rebuild of its mutable Pages shell. */
export async function prepareRollingBaseline() {
	const runner = process.env.RUNNER_TEMP;
	assert.ok(runner);
	const previous = process.env.ZPOS_ROLLING_PREVIOUS_SHA;
	const candidate = process.env.RELEASE_COMMIT_SHA;
	const artifact = join(runner, 'zpos-rolling-previous-release');
	const before = readManifest(join(artifact, MANIFEST_PATH));
	const proof = JSON.parse(
		await readFile(join(runner, 'zpos-rolling-proof', 'zpos-rolling-staging-proof.json'), 'utf8')
	);
	assertRollingReleaseEvidence(before, readManifest(), proof, { previous, candidate });
	git(['merge-base', '--is-ancestor', previous, candidate], 'Baseline bukan leluhur kandidat');
	git(
		[
			'diff',
			'--quiet',
			previous,
			candidate,
			'--',
			'drizzle/',
			'package.json',
			'pnpm-lock.yaml',
			'pnpm-workspace.yaml',
			'wrangler.jsonc',
			'wrangler.pages.jsonc',
			'wrangler.realtime.jsonc',
			'scripts/branch-production-candidate-config.mjs',
			'scripts/branch-account-staging-config.mjs',
			'staging/staging-gateway-pages.mjs'
		],
		'Paket, skema, atau binding berubah; gunakan jalur shift tertutup'
	);

	// Wrangling the old generated modules uses the same frozen dependency installation as this checkout.
	const dir = await mkdtemp(resolve('.svelte-kit', 'zpos-rolling-'));
	const checkout = join(dir, 'previous');
	let registered = false;
	const clean = async () => {
		if (registered)
			git(['worktree', 'remove', '--force', checkout], 'Workspace baseline belum dibersihkan');
		await rm(dir, { recursive: true, force: true });
	};
	try {
		git(['worktree', 'add', '--detach', checkout, previous], 'Checkout baseline tidak tersedia');
		registered = true;
		await cp(join(artifact, MANIFEST_PATH), join(checkout, MANIFEST_PATH), {
			force: false,
			errorOnExist: true
		});
		for (const [path, hashes] of [
			[ARTIFACT_ROOT, before.files],
			...RUNTIME_ROOTS.map((root) => [root, before.runtime_files[root]])
		]) {
			await verifyBuiltSnapshot(join(artifact, path), hashes);
			await cp(join(artifact, path), join(checkout, path), {
				recursive: true,
				force: false,
				errorOnExist: true
			});
			await verifyBuiltSnapshot(join(checkout, path), hashes);
		}
		return { dir, checkout, clean };
	} catch (cause) {
		await clean();
		throw cause;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	assert.deepEqual(process.argv.slice(2), ['--verify-only']);
	assert.equal(process.env.GITHUB_ACTIONS, 'true');
	assert.equal(process.env.GITHUB_REF, 'refs/heads/release/branch-account-staging');
	const baseline = await prepareRollingBaseline();
	try {
		const compatibility = JSON.parse(await readFile('wrangler.pages.jsonc', 'utf8'));
		await bundleProductionPages({
			checkout: baseline.checkout,
			dir: join(baseline.dir, 'previous-wrapper'),
			compatibility,
			sync: true
		});
		await bundleProductionPages({
			checkout: process.cwd(),
			dir: join(baseline.dir, 'candidate-wrapper'),
			compatibility
		});
		console.log(
			'Baseline, bukti rolling staging, dan bundle Pages kedua versi terverifikasi (tanpa deploy).'
		);
	} finally {
		await baseline.clean();
	}
}
