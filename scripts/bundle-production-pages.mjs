import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wrangler } from './deploy-branch-worker-cli.mjs';

/** Rebuild only generated aliases and the deployment wrapper, not the verified application. */
export async function bundleProductionPages({ checkout, dir, compatibility, sync = false }) {
	if (sync) {
		const cli = fileURLToPath(
			new URL('../node_modules/@sveltejs/kit/svelte-kit.js', import.meta.url)
		);
		const env = Object.fromEntries(
			Object.entries(process.env).filter(([key]) =>
				/^(PATH|HOME|USERPROFILE|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|APPDATA|LOCALAPPDATA)$/i.test(
					key
				)
			)
		);
		const result = spawnSync(process.execPath, [cli, 'sync'], {
			cwd: checkout,
			env,
			stdio: 'inherit',
			timeout: 90_000
		});
		if (result.error) throw result.error;
		assert.equal(result.status, 0, 'Alias SvelteKit untuk checkout Pages belum dibuat');
	}
	const name = 'zpos-pages-bundle-only';
	await mkdir(dir, { recursive: true });
	const config = join(dir, 'bundle.json');
	const bundle = join(dir, 'bundle');
	await writeFile(
		config,
		JSON.stringify({
			name,
			main: resolve(checkout, 'staging/branch-account-pages.mjs'),
			compatibility_date: compatibility.compatibility_date,
			compatibility_flags: compatibility.compatibility_flags
		}),
		{ flag: 'wx', mode: 0o600 }
	);
	wrangler(name, config, undefined, ['deploy', '--dry-run', '--outdir', bundle]);
	const output = await readdir(bundle);
	assert.ok(
		output.includes('branch-account-pages.js') &&
			output.every(
				(file) =>
					file === 'branch-account-pages.js' || file === 'README.md' || file.endsWith('.map')
			),
		'Gateway Pages harus berupa satu modul tanpa file runtime tambahan'
	);
	return join(bundle, 'branch-account-pages.js');
}
