import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	canonicalizeExternalPath,
	normalizeForCompare,
	REPO_ROOT,
	WORKSPACE_ROOT
} from './external-backup-path.mjs';
import {
	ACTIVE_BACKUP_SCHEMA,
	BACKUP_ENV_KEYS,
	buildBackupChildEnv,
	CONFIG_FILE,
	createRtkRunner,
	EXPECTED_BINDINGS,
	LEGACY_BACKUP_SCHEMA,
	loadActiveBackupInventory,
	loadAllowlistedEnv,
	parseAndVerifyInfo,
	parseArgs,
	redactValues,
	stripJsonc,
	validateD1Config
} from './d1-backup-config.mjs';
import {
	atomicWriteJson,
	exactManifestEntries,
	fsyncFile,
	verifyManifest,
	verifySqlFile
} from './d1-backup-manifest.mjs';

export {
	BACKUP_ENV_KEYS,
	buildBackupChildEnv,
	canonicalizeExternalPath,
	CONFIG_FILE,
	createRtkRunner,
	EXPECTED_BINDINGS,
	loadActiveBackupInventory,
	loadAllowlistedEnv,
	parseAndVerifyInfo,
	parseArgs,
	redactValues,
	REPO_ROOT,
	stripJsonc,
	validateD1Config,
	verifyManifest,
	WORKSPACE_ROOT
};

export async function runBackup({
	outputDir,
	envFile,
	activeInventory,
	repoRoot = REPO_ROOT,
	workspaceRoot = WORKSPACE_ROOT,
	configText,
	runner = createRtkRunner(),
	processEnv = process.env,
	now = () => new Date(),
	uuid = () => randomUUID(),
	fs = {}
}) {
	const pathMkdir = fs.mkdir ?? mkdir;
	const pathRealpath = fs.realpath ?? realpath;
	const pathChmod = fs.chmod ?? chmod;
	const pathWriteFile = fs.writeFile ?? writeFile;
	const pathReadFile = fs.readFile ?? readFile;
	const pathRm = fs.rm ?? rm;
	const canonicalTarget = await canonicalizeExternalPath(outputDir, {
		repoRoot,
		workspaceRoot,
		fs
	});
	if (activeInventory && (envFile || configText))
		throw new Error('Backup aktif tidak memakai konfigurasi atau kredensial legacy');
	const legacyConfig = activeInventory
		? null
		: (configText ?? (await pathReadFile(resolve(repoRoot, CONFIG_FILE), 'utf8')));
	const config = activeInventory
		? await loadActiveBackupInventory(activeInventory, { repoRoot, workspaceRoot, fs })
		: validateD1Config(legacyConfig);
	const legacySecrets = activeInventory
		? null
		: await loadAllowlistedEnv(envFile, BACKUP_ENV_KEYS, { processEnv });
	const credentials = await Promise.all(
		config.map(async (database) => {
			if (!activeInventory) return legacySecrets;
			const credentialFile = await canonicalizeExternalPath(database.tokenEnvFile, {
				repoRoot,
				workspaceRoot,
				fs,
				mustExist: true
			});
			const values = await loadAllowlistedEnv(
				credentialFile,
				[database.tokenEnvKey, 'CLOUDFLARE_ACCOUNT_ID'],
				{ processEnv: {} }
			);
			const token = values[database.tokenEnvKey];
			if (
				!token ||
				(values.CLOUDFLARE_ACCOUNT_ID && values.CLOUDFLARE_ACCOUNT_ID !== database.accountId)
			)
				throw new Error(`Kredensial D1 aktif tidak cocok: ${database.binding}`);
			return { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: database.accountId };
		})
	);
	const secrets = credentials.flatMap((credential) => Object.values(credential));
	const safeTimestamp = now().toISOString().replace(/[:.]/g, '-');
	const runDir = join(canonicalTarget, `backup-${safeTimestamp}-${uuid()}`);
	let runCreated = false;
	try {
		await pathMkdir(canonicalTarget, { recursive: true, mode: 0o700 });
		const resolvedTarget = await pathRealpath(canonicalTarget);
		await canonicalizeExternalPath(resolvedTarget, {
			repoRoot,
			workspaceRoot,
			mustExist: true,
			fs
		});
		await pathChmod(canonicalTarget, 0o700).catch(() => undefined);
		await pathMkdir(runDir, { recursive: false, mode: 0o700 });
		runCreated = true;
		await pathChmod(runDir, 0o700).catch(() => undefined);
		const shards = [];
		const targetDir = activeInventory ? join(runDir, '.targets') : null;
		if (targetDir) await pathMkdir(targetDir, { mode: 0o700 });
		try {
			const targets = [];
			for (const [index, database] of config.entries()) {
				const configPath = targetDir ? join(targetDir, `${database.binding}.json`) : CONFIG_FILE;
				if (targetDir)
					await pathWriteFile(
						configPath,
						JSON.stringify({
							account_id: database.accountId,
							d1_databases: [
								{
									binding: database.binding,
									database_name: database.name,
									database_id: database.id
								}
							]
						}),
						{ flag: 'wx', mode: 0o600 }
					);
				const childSecrets = credentials[index];
				targets.push({
					database,
					configPath,
					options: {
						cwd: repoRoot,
						env: buildBackupChildEnv(childSecrets, processEnv),
						secrets: childSecrets
					}
				});
			}
			// Stop before exporting any shard if even one configured identity does not match.
			for (const { database, configPath, options } of targets) {
				const infoArgs = [
					'pnpm',
					'exec',
					'wrangler',
					'd1',
					'info',
					database.name,
					'--config',
					configPath,
					'--json'
				];
				const infoResult = await runner(infoArgs, options);
				parseAndVerifyInfo(infoResult.stdout, database);
			}
			for (const { database, configPath, options } of targets) {
				const file = `${database.binding.toLowerCase()}.sql`;
				const outputPath = join(runDir, file);
				await runner(
					[
						'pnpm',
						'exec',
						'wrangler',
						'd1',
						'export',
						database.name,
						'--config',
						configPath,
						'--remote',
						'--skip-confirmation',
						'--output',
						outputPath
					],
					options
				);
				const verified = await verifySqlFile(outputPath, fs);
				shards.push({
					binding: database.binding,
					name: database.name,
					database_id: database.id,
					...(activeInventory ? { account_id: database.accountId } : {}),
					version: 'production',
					file,
					bytes: verified.bytes,
					sha256: verified.sha256,
					exported_at: now().toISOString()
				});
			}
		} finally {
			if (targetDir) await pathRm(targetDir, { recursive: true, force: true });
		}
		const manifest = {
			schema: activeInventory ? ACTIVE_BACKUP_SCHEMA : LEGACY_BACKUP_SCHEMA,
			created_at: now().toISOString(),
			shards
		};
		exactManifestEntries(manifest);
		const manifestPath = join(runDir, 'manifest.sha256.json');
		await atomicWriteJson(manifestPath, manifest, fs);
		await verifyManifest(manifestPath, {
			repoRoot,
			workspaceRoot,
			configText: legacyConfig,
			activeInventory,
			fs
		});
		const completePath = join(runDir, 'COMPLETE');
		await pathWriteFile(completePath, 'verified\n', { mode: 0o600, flag: 'wx' });
		await fsyncFile(completePath, fs);
		return { runDir, manifestPath, shardCount: 3 };
	} catch (error) {
		if (runCreated) {
			const failed = {
				status: 'FAILED',
				failed_at: now().toISOString(),
				error: redactValues(error instanceof Error ? error.message : String(error), secrets).slice(
					0,
					500
				)
			};
			await atomicWriteJson(join(runDir, 'FAILED.json'), failed, fs).catch(() => undefined);
		}
		// eslint-disable-next-line preserve-caught-error -- Sengaja tidak menempelkan cause mentah agar nilai secret tidak bocor.
		throw new Error(redactValues(error instanceof Error ? error.message : String(error), secrets));
	}
}

export async function main(argv = process.argv.slice(2)) {
	const args = parseArgs(argv);
	if (args.verifyManifest) {
		const result = await verifyManifest(args.verifyManifest, {
			activeInventory: args.activeInventory,
			requireComplete: Boolean(args.activeInventory)
		});
		console.log(`PASS manifest verified: ${result.manifestPath} (${result.shardCount} shards)`);
		return;
	}
	const result = await runBackup({
		outputDir: args.outputDir,
		envFile: args.envFile,
		activeInventory: args.activeInventory
	});
	console.log(`PASS backup complete: ${result.manifestPath} (${result.shardCount} shards)`);
}

const isCli =
	process.argv[1] &&
	normalizeForCompare(fileURLToPath(new URL(import.meta.url))) ===
		normalizeForCompare(resolve(process.argv[1]));
if (isCli) {
	main().catch((error) => {
		console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	});
}
