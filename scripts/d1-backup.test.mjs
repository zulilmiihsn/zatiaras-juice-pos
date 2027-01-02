import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
	canonicalizeExternalPath,
	createRtkRunner,
	parseAndVerifyInfo,
	parseArgs,
	runBackup,
	validateD1Config,
	verifyManifest
} from './d1-backup.mjs';
import {
	activeFixture,
	activeRunner,
	CONFIG,
	fakeRunner,
	sandbox
} from './d1-backup-test-fixtures.mjs';

test('backup CLI requires an explicit active inventory or legacy source', () => {
	assert.throws(() => parseArgs(['--output-dir', 'D:\\outside']), /active-inventory|legacy-source/);
	assert.equal(
		parseArgs(['--output-dir', 'D:\\outside', '--active-inventory', 'D:\\inventory.json'])
			.activeInventory,
		'D:\\inventory.json'
	);
	assert.throws(() =>
		parseArgs([
			'--output-dir',
			'D:\\outside',
			'--active-inventory',
			'D:\\inventory.json',
			'--env-file',
			'legacy.env'
		])
	);
});

test('accepts the pnpm argument separator only in the first position', () => {
	assert.equal(
		parseArgs(['--', '--legacy-source', '--output-dir', 'D:\\outside']).outputDir,
		'D:\\outside'
	);
	assert.throws(() => parseArgs(['--output-dir', 'D:\\outside', '--']));
});

test('rejects missing, relative, repository, and workspace destinations before runner', async () => {
	const box = await sandbox();
	try {
		for (const destination of [
			'relative/path',
			box.repo,
			join(box.repo, 'backups'),
			box.workspace
		]) {
			await assert.rejects(
				() =>
					runBackup({
						outputDir: destination,
						repoRoot: box.repo,
						workspaceRoot: box.workspace,
						configText: CONFIG,
						runner: async () => assert.fail('runner must not execute')
					}),
				/path absolut|luar repository/
			);
		}
	} finally {
		await box.cleanup();
	}
});

test('rejects symlink or junction destinations resolving into workspace', async (t) => {
	const box = await sandbox();
	try {
		const link = join(box.external, 'redirect');
		try {
			await symlink(box.repo, link, process.platform === 'win32' ? 'junction' : 'dir');
		} catch (error) {
			t.skip(`symlink/junction unavailable: ${error.code}`);
			return;
		}
		await assert.rejects(
			() =>
				canonicalizeExternalPath(link, {
					repoRoot: box.repo,
					workspaceRoot: box.workspace,
					mustExist: true
				}),
			/workspace/
		);
	} finally {
		await box.cleanup();
	}
});

test('active backup pins all account/database identities and never mixes credentials', async () => {
	const box = await sandbox();
	try {
		const fx = await activeFixture(box);
		const fake = activeRunner(fx);
		const result = await runBackup({
			...fx.options,
			outputDir: fx.outputDir,
			processEnv: {},
			runner: fake.runner
		});
		assert.deepEqual(fake.operations, ['info', 'info', 'info', 'export', 'export', 'export']);
		const verified = await verifyManifest(result.manifestPath, {
			...fx.options,
			requireComplete: true
		});
		assert.equal(verified.manifest.schema, 'zatiaraspos-d1-backup-v2');
		assert.deepEqual(
			verified.manifest.shards.map(({ account_id }) => account_id),
			fx.branches.map((b) => fx.inventory.branches[b].account_id)
		);
		assert.ok(!JSON.stringify(verified.manifest).includes('fixture-credential-'));
		assert.ok(!(await readdir(result.runDir)).includes('.targets'));
		await assert.rejects(
			verifyManifest(result.manifestPath, { repoRoot: box.repo, workspaceRoot: box.workspace }),
			/--active-inventory/
		);
		verified.manifest.shards[2].account_id = verified.manifest.shards[1].account_id;
		await writeFile(result.manifestPath, JSON.stringify(verified.manifest));
		await assert.rejects(
			verifyManifest(result.manifestPath, fx.options),
			/Entry manifest tidak valid/
		);
	} finally {
		await box.cleanup();
	}
});

test('active backup checks all identities before exporting and rejects a duplicate account', async () => {
	const box = await sandbox();
	try {
		const fx = await activeFixture(box);
		const fake = activeRunner(fx, 'berau');
		await assert.rejects(
			runBackup({ ...fx.options, outputDir: fx.outputDir, processEnv: {}, runner: fake.runner }),
			/Identitas D1 DB_BERAU_GROUP/
		);
		assert.deepEqual(fake.operations, ['info', 'info', 'info']);
		const [failedId] = await readdir(fx.outputDir);
		assert.deepEqual(await readdir(join(fx.outputDir, failedId)), ['FAILED.json']);
		fx.inventory.branches.berau.account_id = fx.inventory.branches.balikpapan.account_id;
		await fx.save();
		await assert.rejects(
			runBackup({
				...fx.options,
				outputDir: fx.outputDir,
				runner: async () => assert.fail('runner must not execute')
			}),
			/tiga akun/
		);
	} finally {
		await box.cleanup();
	}
});

test('requires exact three configured bindings with unique names and IDs', () => {
	assert.equal(validateD1Config(CONFIG).length, 3);
	const parsed = JSON.parse(CONFIG);
	assert.throws(() => validateD1Config({ d1_databases: parsed.d1_databases.slice(0, 2) }));
	assert.throws(() =>
		validateD1Config({
			d1_databases: parsed.d1_databases.map((item, index) => ({
				...item,
				binding: index === 2 ? 'DB_OTHER' : item.binding
			}))
		})
	);
	assert.throws(() =>
		validateD1Config({
			d1_databases: parsed.d1_databases.map((item) => ({ ...item, database_name: 'duplicate' }))
		})
	);
	assert.throws(() =>
		validateD1Config({
			d1_databases: parsed.d1_databases.map((item) => ({ ...item, database_id: '' }))
		})
	);
});

test('accepts Wrangler production info without a version field and rejects explicit non-production', () => {
	const expected = validateD1Config(CONFIG)[0];
	assert.equal(
		parseAndVerifyInfo(JSON.stringify({ name: expected.name, uuid: expected.id }), expected)
			.version,
		'production'
	);
	assert.throws(() =>
		parseAndVerifyInfo(
			JSON.stringify({ name: expected.name, uuid: expected.id, version: 'preview' }),
			expected
		)
	);
});

test('default child runner runs wrangler directly, shell false, and rejects unsafe D1 operations', async () => {
	const spawned = [];
	const runner = createRtkRunner({
		spawn(command, args, options) {
			spawned.push({ command, args, options });
			return { status: 0, stdout: '{}', stderr: '' };
		}
	});
	await runner(['pnpm', 'exec', 'wrangler', 'd1', 'info', 'db-1', '--config', 'x', '--json']);
	assert.equal(spawned[0].command, process.execPath);
	assert.match(String(spawned[0].args[0]), /wrangler(?:\.js)?$/);
	assert.deepEqual(spawned[0].args.slice(1), ['d1', 'info', 'db-1', '--config', 'x', '--json']);
	assert.equal(spawned[0].options.shell, false);
	assert.equal(
		spawned[0].options.env.WRANGLER_WRITE_LOGS,
		'false',
		'Wrangler disk logs must not persist presigned full-database download URLs'
	);
	await runner(
		[
			'pnpm',
			'exec',
			'wrangler',
			'd1',
			'export',
			'db-1',
			'--remote',
			'--skip-confirmation',
			'--output',
			'private.sql'
		],
		{ env: { WRANGLER_WRITE_LOGS: 'true' } }
	);
	assert.equal(spawned[1].options.env.WRANGLER_WRITE_LOGS, 'false');
	assert.equal(spawned[1].options.shell, false);
	assert.equal(spawned[1].command, process.execPath);
	await assert.rejects(
		() =>
			runner(['pnpm', 'exec', 'wrangler', 'd1', 'execute', 'db-1', '--command', 'DELETE FROM x']),
		/allowlist/
	);
});

test('Wrangler failures cannot disclose an export URL or API token', async () => {
	const token = 'fixture-token';
	const runner = createRtkRunner({
		spawn: () => ({
			status: 1,
			stdout: '',
			stderr: `Download failed https://export.invalid/secret?signature=fixture ${token}`
		})
	});
	await assert.rejects(
		() =>
			runner(
				[
					'pnpm',
					'exec',
					'wrangler',
					'd1',
					'export',
					'db-1',
					'--remote',
					'--skip-confirmation',
					'--output',
					'private.sql'
				],
				{ secrets: { token } }
			),
		(error) => {
			assert.match(error.message, /Download failed \[URL\] \[REDACTED\]/);
			assert.doesNotMatch(error.message, /signature=|fixture-token/);
			return true;
		}
	);
});

test('identity mismatch and zero-byte export fail without COMPLETE', async () => {
	for (const options of [{ mismatch: true }, { zeroByte: true }]) {
		const box = await sandbox();
		try {
			const fake = fakeRunner(options);
			await assert.rejects(() =>
				runBackup({
					outputDir: box.external,
					repoRoot: box.repo,
					workspaceRoot: box.workspace,
					configText: CONFIG,
					runner: fake.runner
				})
			);
			assert.equal(
				fake.calls.some((call) => call.args.includes('execute')),
				false
			);
		} finally {
			await box.cleanup();
		}
	}
});

test('loaded secret values are absent from child argv and sanitized failures', async () => {
	const box = await sandbox();
	try {
		const envFile = join(box.root, '.env');
		const token = 'secret-token-for-test';
		const account = 'secret-account-for-test';
		await writeFile(
			envFile,
			`CLOUDFLARE_API_TOKEN=${token}\nCLOUDFLARE_ACCOUNT_ID=${account}\nIGNORED=value\n`
		);
		const fake = fakeRunner({ secrets: [token, account] });
		const result = await runBackup({
			outputDir: box.external,
			envFile,
			repoRoot: box.repo,
			workspaceRoot: box.workspace,
			configText: CONFIG,
			runner: fake.runner,
			processEnv: {}
		});
		assert.equal(result.shardCount, 3);
		for (const call of fake.calls) {
			assert.deepEqual(Object.keys(call.options.env).sort(), [
				'CLOUDFLARE_ACCOUNT_ID',
				'CLOUDFLARE_API_TOKEN'
			]);
		}
	} finally {
		await box.cleanup();
	}
});

test('recovery COMPLETE must be a regular file and FAILED marker must veto it', async () => {
	const box = await sandbox();
	try {
		const result = await runBackup({
			outputDir: box.external,
			repoRoot: box.repo,
			workspaceRoot: box.workspace,
			configText: CONFIG,
			runner: fakeRunner().runner
		});
		const options = {
			repoRoot: box.repo,
			workspaceRoot: box.workspace,
			configText: CONFIG,
			requireComplete: true
		};
		await writeFile(join(result.runDir, 'FAILED.json'), '{"status":"FAILED"}');
		await assert.rejects(verifyManifest(result.manifestPath, options), /FAILED/);
		await rm(join(result.runDir, 'FAILED.json'));
		await rm(join(result.runDir, 'COMPLETE'));
		await mkdir(join(result.runDir, 'COMPLETE'));
		await assert.rejects(verifyManifest(result.manifestPath, options), /COMPLETE.*reguler/);
	} finally {
		await box.cleanup();
	}
});

test('exact-three backup succeeds and tampered hash is rejected', async () => {
	const box = await sandbox();
	try {
		const fake = fakeRunner();
		const result = await runBackup({
			outputDir: box.external,
			repoRoot: box.repo,
			workspaceRoot: box.workspace,
			configText: CONFIG,
			runner: fake.runner
		});
		assert.equal(result.shardCount, 3);
		assert.equal(fake.calls.filter((call) => call.args[4] === 'info').length, 3);
		assert.equal(fake.calls.filter((call) => call.args[4] === 'export').length, 3);
		assert.equal(
			fake.calls.some((call) =>
				call.args.some((arg) =>
					['execute', 'migrations', 'restore', 'delete', '--command'].includes(arg)
				)
			),
			false
		);
		const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8'));
		assert.equal(manifest.shards.length, 3);
		await verifyManifest(result.manifestPath, {
			repoRoot: box.repo,
			workspaceRoot: box.workspace,
			configText: CONFIG
		});
		const shardPath = join(dirname(result.manifestPath), manifest.shards[0].file);
		await writeFile(shardPath, 'PRAGMA tampered=TRUE;\n');
		await assert.rejects(
			() =>
				verifyManifest(result.manifestPath, {
					repoRoot: box.repo,
					workspaceRoot: box.workspace,
					configText: CONFIG
				}),
			/Hash\/readback/
		);
	} finally {
		await box.cleanup();
	}
});
