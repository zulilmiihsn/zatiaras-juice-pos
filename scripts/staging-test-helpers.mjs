import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
export const production = ['wrangler.jsonc', 'wrangler.pages.jsonc', 'wrangler.realtime.jsonc'].map(
	read
);
export const productionIds = new Set(
	production.flatMap((text) =>
		[...text.matchAll(/"database_id": "([0-9a-f-]{36})"/g)].map((m) => m[1])
	)
);

export function deployGuard(step) {
	const workflow = read('.github/workflows/verify-release.yml').replace(/\r\n/g, '\n');
	const block = workflow.split(`      - name: ${step}\n`)[1]?.split('\n      - name: ')[0];
	const command = block?.split('        run: |\n')[1];
	assert.ok(command, `Shell gate workflow tidak ditemukan: ${step}`);
	return { block, command: command.replace(/^ {10}/gm, '') };
}

function deployGuardShell() {
	if (process.platform !== 'win32') return 'bash';

	// System32's bash.exe starts WSL. Prefer the shell shipped with Git for Windows.
	const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8', timeout: 5000 });
	if (git.status === 0) {
		const bash = join(git.stdout.trim(), '..', '..', '..', 'bin', 'bash.exe');
		if (existsSync(bash)) return bash;
	}
	return 'bash';
}

const guardShell = deployGuardShell();

export function runDeployGuard(command, env) {
	return spawnSync(guardShell, ['-euc', command], {
		env: { ...process.env, ...env },
		encoding: 'utf8',
		timeout: 5000
	});
}
