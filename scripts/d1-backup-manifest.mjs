import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
	canonicalizeExternalPath,
	normalizeForCompare,
	REPO_ROOT,
	WORKSPACE_ROOT
} from './external-backup-path.mjs';
import {
	ACTIVE_BACKUP_SCHEMA,
	CONFIG_FILE,
	EXPECTED_BINDINGS,
	LEGACY_BACKUP_SCHEMA,
	loadActiveBackupInventory,
	validateD1Config
} from './d1-backup-config.mjs';

const SQL_PREFIX = /^\s*(?:--|PRAGMA\b|CREATE\s+TABLE\b|INSERT\s+INTO\b|BEGIN\s+TRANSACTION\b)/i;

export async function hashFile(path, fs = {}) {
	const pathReadFile = fs.readFile ?? readFile;
	const contents = await pathReadFile(path);
	return createHash('sha256').update(contents).digest('hex');
}

export async function fsyncFile(path, fs = {}) {
	const pathOpen = fs.open ?? open;
	const handle = await pathOpen(path, 'r+');
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

export async function atomicWriteJson(path, value, fs = {}) {
	const pathWriteFile = fs.writeFile ?? writeFile;
	const pathRename = fs.rename ?? rename;
	const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
	await pathWriteFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, {
		encoding: 'utf8',
		mode: 0o600,
		flag: 'wx'
	});
	await fsyncFile(tempPath, fs);
	await pathRename(tempPath, path);
	await fsyncFile(path, fs);
	const pathReadFile = fs.readFile ?? readFile;
	const readback = JSON.parse(await pathReadFile(path, 'utf8'));
	if (JSON.stringify(readback) !== JSON.stringify(value))
		throw new Error('Readback manifest tidak cocok');
	return readback;
}

export async function verifySqlFile(path, fs = {}) {
	const pathStat = fs.stat ?? stat;
	const pathReadFile = fs.readFile ?? readFile;
	const info = await pathStat(path);
	if (!info.isFile() || info.size <= 0)
		throw new Error('Export SQL wajib berupa file reguler nonempty');
	const prefix = (await pathReadFile(path, 'utf8')).slice(0, 4096);
	if (!SQL_PREFIX.test(prefix)) throw new Error('Export tidak dikenali sebagai SQL D1');
	return { bytes: info.size, sha256: await hashFile(path, fs) };
}

export function exactManifestEntries(manifest) {
	if (!manifest || ![LEGACY_BACKUP_SCHEMA, ACTIVE_BACKUP_SCHEMA].includes(manifest.schema)) {
		throw new Error('Schema manifest tidak dikenali');
	}
	if (!Array.isArray(manifest.shards) || manifest.shards.length !== 3) {
		throw new Error('Manifest wajib memiliki tepat tiga shard');
	}
	const bindings = manifest.shards.map((entry) => entry.binding);
	if (
		new Set(bindings).size !== 3 ||
		!EXPECTED_BINDINGS.every((binding) => bindings.includes(binding))
	) {
		throw new Error('Set shard manifest tidak cocok');
	}
	const files = manifest.shards.map((entry) => entry.file);
	if (new Set(files).size !== 3) throw new Error('Nama file manifest harus unik');
	return manifest.shards;
}

export async function verifyManifest(
	manifestPath,
	{
		repoRoot = REPO_ROOT,
		workspaceRoot = WORKSPACE_ROOT,
		configText,
		activeInventory,
		fs = {},
		requireComplete = false
	} = {}
) {
	const canonicalManifest = await canonicalizeExternalPath(manifestPath, {
		repoRoot,
		workspaceRoot,
		mustExist: true,
		fs
	});
	const pathReadFile = fs.readFile ?? readFile;
	const pathLstat = fs.lstat ?? lstat;
	if (requireComplete) {
		const complete = await pathLstat(join(dirname(canonicalManifest), 'COMPLETE')).catch(
			() => null
		);
		if (!complete?.isFile() || complete.isSymbolicLink())
			throw new Error('COMPLETE wajib file reguler sebelum recovery');
		const failed = await pathLstat(join(dirname(canonicalManifest), 'FAILED.json')).catch(
			(error) => {
				if (error.code !== 'ENOENT') throw error;
				return null;
			}
		);
		if (failed)
			throw new Error('Backup FAILED tidak boleh authorize recovery meskipun COMPLETE ada');
	}
	const manifest = JSON.parse(await pathReadFile(canonicalManifest, 'utf8'));
	const shards = exactManifestEntries(manifest);
	const active = manifest.schema === ACTIVE_BACKUP_SCHEMA;
	if (active !== Boolean(activeInventory))
		throw new Error(
			'Manifest aktif wajib diverifikasi dengan --active-inventory; manifest lama tidak menggunakannya'
		);
	const configured = active
		? await loadActiveBackupInventory(activeInventory, { repoRoot, workspaceRoot, fs })
		: validateD1Config(configText ?? (await pathReadFile(resolve(repoRoot, CONFIG_FILE), 'utf8')));
	const byBinding = new Map(configured.map((entry) => [entry.binding, entry]));
	for (const entry of shards) {
		const expected = byBinding.get(entry.binding);
		if (
			!expected ||
			entry.name !== expected.name ||
			entry.database_id !== expected.id ||
			(active && entry.account_id !== expected.accountId) ||
			entry.version !== 'production' ||
			typeof entry.file !== 'string' ||
			entry.file !== entry.file.replaceAll('\\', '/') ||
			entry.file.includes('/') ||
			entry.file.includes('..') ||
			!entry.file.endsWith('.sql') ||
			!Number.isSafeInteger(entry.bytes) ||
			entry.bytes <= 0 ||
			!/^[0-9a-f]{64}$/.test(entry.sha256)
		) {
			throw new Error(`Entry manifest tidak valid: ${entry.binding}`);
		}
		const originalPath = join(dirname(canonicalManifest), entry.file);
		const sqlPath = await canonicalizeExternalPath(originalPath, {
			repoRoot,
			workspaceRoot,
			mustExist: true,
			fs
		});
		if (
			normalizeForCompare(dirname(sqlPath)) !== normalizeForCompare(dirname(canonicalManifest)) ||
			(await pathLstat(originalPath)).isSymbolicLink()
		)
			throw new Error('File shard wajib reguler di root backup yang sama, tanpa symlink escape');
		const verified = await verifySqlFile(sqlPath, fs);
		if (verified.bytes !== entry.bytes || verified.sha256 !== entry.sha256) {
			throw new Error(`Hash/readback shard tidak cocok: ${entry.binding}`);
		}
	}
	return { manifestPath: canonicalManifest, manifest, shardCount: 3, verified: true };
}
