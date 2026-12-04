import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { wranglerInvocation } from './wrangler-cli.mjs';
import { workerVersionId } from './rolling-worker-versions.mjs';

export function wrangler(name, config, token, args, input) {
	return runWrangler(name, token, [...args, '--config', config], input);
}

export function wranglerPages(name, cwd, token, account, args, input) {
	if (!/^[a-f0-9]{32}$/.test(account)) throw new Error('Akun Pages tidak valid');
	return runWrangler(name, token, ['pages', ...args, '--cwd', cwd], input, account);
}

export async function uploadWorkerVersion(name, config, token, sha) {
	assert.match(sha, /^[a-f0-9]{40}$/);
	const output = `${config}.versions.jsonl`;
	await writeFile(output, '', { flag: 'wx', mode: 0o600 });
	runWrangler(
		name,
		token,
		['versions', 'upload', '--keep-vars', '--tag', sha, '--config', config],
		undefined,
		undefined,
		output
	);
	const records = (await readFile(output, 'utf8'))
		.trim()
		.split(/\r?\n/)
		.map((line) => JSON.parse(line))
		.filter((row) => row.type === 'version-upload');
	assert.equal(records.length, 1, `${name}: keluaran upload belum terkonfirmasi`);
	assert.equal(records[0].version, 1);
	assert.equal(records[0].worker_name, name);
	assert.match(records[0].version_id, workerVersionId);
	return records[0].version_id;
}

export async function deployWorkerVersion(name, config, token, { from, to, active }) {
	assert.match(from, workerVersionId);
	assert.match(to, workerVersionId);
	assert.notEqual(from, to);
	assert.equal(await active(), from, `${name}: versi aktif berubah sebelum perpindahan`);
	wrangler(name, config, token, ['versions', 'deploy', `${to}@100%`, '--yes']);
	for (const delay of [0, 500, 1000, 2000, 4000, 8000]) {
		if (delay) await sleep(delay);
		const observed = await active();
		if (observed === to) return;
		assert.equal(observed, from, `${name}: versi Worker berubah di luar rilis`);
	}
	throw Error(`${name}: versi yang diminta belum aktif`);
}

function runWrangler(name, token, args, input, account, output) {
	assert.ok(
		token || (args[0] === 'deploy' && args.includes('--dry-run')),
		'Wrangler memerlukan token kecuali untuk bundling dry-run'
	);
	const run = wranglerInvocation(args);
	// Only the credential of the current deployment crosses the subprocess boundary.
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([name]) =>
			/^(PATH|HOME|USERPROFILE|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|APPDATA|LOCALAPPDATA)$/i.test(name)
		)
	);
	const result = spawnSync(run.command, run.args, {
		...run.options,
		env: {
			...env,
			...(token ? { CLOUDFLARE_API_TOKEN: token } : {}),
			...(account ? { CLOUDFLARE_ACCOUNT_ID: account } : {}),
			...(output ? { WRANGLER_OUTPUT_FILE_PATH: output } : {}),
			WRANGLER_SEND_METRICS: 'false',
			WRANGLER_WRITE_LOGS: 'false'
		},
		input,
		timeout: 90_000
	});
	if (result.error || result.status !== 0) {
		// Secret upload receives derived values on stdin; never include its CLI output in logs.
		const stderr = result.stderr ?? '';
		const details =
			input === undefined
				? (token ? stderr.replaceAll(token, '[REDACTED]') : stderr)
						.replaceAll('\u001b', '')
						.replace(/https?:\/\/[^\s)\]"']+/g, '[URL]')
						.replaceAll('\r', '')
						.trim()
						.slice(-1800)
				: '';
		throw new Error(
			`${name}: Wrangler ${args.join(' ')} gagal (${result.error?.code ?? result.status})${details ? `\n${details}` : ''}`
		);
	}
}
