import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { resolve, join, relative } from 'node:path';
import { snapshotBuiltAssets } from '../../test-fixtures/compiled-browser.mjs';
import { wranglerInvocation } from '../../wrangler-cli.mjs';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

export async function bundleCompiledPages({ directory, browserMode, root, entry }) {
	const assetsPath = join(directory, 'public-assets');
	const assetsSnapshot = browserMode
		? await snapshotBuiltAssets(resolve('.svelte-kit/cloudflare'), assetsPath)
		: null;
	const d1Databases = Object.fromEntries(
		['DB_SAMARINDA_GROUP', 'DB_BALIKPAPAN_GROUP', 'DB_BERAU_GROUP'].map((binding) => [
			binding,
			randomUUID()
		])
	);
	const common = {
		modules: true,
		compatibilityDate: '2026-06-29',
		compatibilityFlags: ['nodejs_compat'],
		modulesRoot: root
	};
	const configPath = join(directory, 'wrangler.json');
	await writeFile(
		configPath,
		JSON.stringify({
			name: 'owned-compiled-smoke',
			main: entry,
			compatibility_date: common.compatibilityDate,
			compatibility_flags: common.compatibilityFlags,
			d1_databases: Object.entries(d1Databases).map(([binding, database_id]) => ({
				binding,
				database_id,
				database_name: `owned-${binding}`
			})),
			durable_objects: {
				bindings: [
					{ name: 'REALTIME_HUB', class_name: 'RealtimeDurableObject', script_name: 'realtime' }
				]
			}
		}),
		{ mode: 0o600, flag: 'wx' }
	);
	// Real Worker dry-run bundles this exact Pages entry; it is not a Pages deploy/dry-run claim.
	const invocation = wranglerInvocation([
		'deploy',
		'--dry-run',
		'--config',
		configPath,
		'--outdir',
		join(directory, 'bundle')
	]);
	const childEnv = { CLOUDFLARE_SEND_METRICS: 'false', WRANGLER_WRITE_LOGS: 'false', CI: 'true' };
	for (const key of [
		'PATH',
		'PATHEXT',
		'SystemRoot',
		'TEMP',
		'TMP',
		'USERPROFILE',
		'APPDATA',
		'LOCALAPPDATA'
	])
		if (process.env[key]) childEnv[key] = process.env[key];
	const bundled = spawnSync(invocation.command, invocation.args, {
		...invocation.options,
		cwd: directory,
		env: childEnv,
		timeout: 120000
	});
	assert.equal(
		bundled.status,
		0,
		'Owned Wrangler Worker dry-run must compile before smoke; no remote deploy'
	);
	const modules = [];
	for (const file of await readdir(join(directory, 'bundle'))) {
		if (file.endsWith('.js') || file.endsWith('.mjs'))
			modules.push({ type: 'ESModule', path: join(directory, 'bundle', file) });
	}
	assert.ok(modules.length, 'Dry-run must produce actual module bytes');
	const browserModules = [...modules];
	if (browserMode) {
		const routes = JSON.parse(
			await readFile(resolve('.svelte-kit/cloudflare/_routes.json'), 'utf8')
		);
		assert.ok(
			routes.exclude.includes('/sw.js'),
			'Pages serves /sw.js without invoking the application worker'
		);
		const workerPath = './' + relative(directory, modules[0].path).replaceAll('\\', '/');
		const browserEntry = join(directory, 'pages-router.mjs');
		await writeFile(
			browserEntry,
			`import app from ${JSON.stringify(workerPath)};
				export default {fetch(request, env, ctx) {
					const path = new URL(request.url).pathname;
					if (${JSON.stringify(routes.exclude)}.some(rule => rule.endsWith('*') ? path.startsWith(rule.slice(0, -1)) : path === rule)) return env.ASSETS.fetch(request);
					return app.fetch(request, env, ctx);
				}};`
		);
		browserModules.unshift({ type: 'ESModule', path: browserEntry });
	}
	common.modulesRoot = directory;
	const doSource = await readFile(resolve('src/lib/server/realtimeDurableObject.js'), 'utf8');
	const doFile = join(directory, 'real-do.mjs');
	await writeFile(
		doFile,
		doSource + '\nexport default {fetch(){return new Response("Not found",{status:404})}};',
		{ mode: 0o600, flag: 'wx' }
	);
	return {
		common,
		browserModules,
		modules,
		d1Databases,
		assetsPath,
		doFile,
		assetsSnapshot,
		doSource
	};
}

export async function reportArtifactHashes({ modules, doSource, branches, migrations }) {
	const artifactHashes = {};
	for (const file of ['_worker.js', '_worker.sveltekit.js', '_worker.auth.js'])
		artifactHashes[file] = createHash('sha256')
			.update(await readFile(resolve('.svelte-kit/cloudflare', file)))
			.digest('hex');
	for (const module of modules)
		artifactHashes[`wrangler-bundle/${module.path.split(/[\\/]/).at(-1)}`] = createHash('sha256')
			.update(await readFile(module.path))
			.digest('hex');
	artifactHashes['realtimeDurableObject.js'] = createHash('sha256').update(doSource).digest('hex');
	console.log(
		'COMPILED_REALTIME_ARTIFACT ' +
			JSON.stringify({
				scope:
					'local actual workerd; exact Pages entry bundled by owned Wrangler Worker dry-run; not Pages upload or staging',
				artifactHashes,
				branches: Object.keys(branches),
				migrations: migrations.length
			})
	);
}
