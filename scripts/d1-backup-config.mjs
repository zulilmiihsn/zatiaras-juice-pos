import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { canonicalizeExternalPath, REPO_ROOT } from './external-backup-path.mjs';

export const CONFIG_FILE = 'wrangler.pages.jsonc';
export const BRANCHES = Object.freeze(['samarinda', 'balikpapan', 'berau']);
export const EXPECTED_BINDINGS = Object.freeze(
	BRANCHES.map((branch) => `DB_${branch.toUpperCase()}_GROUP`)
);
export const LEGACY_BACKUP_SCHEMA = 'zatiaraspos-d1-backup-v1';
export const ACTIVE_BACKUP_SCHEMA = 'zatiaraspos-d1-backup-v2';
export const BACKUP_ENV_KEYS = Object.freeze(['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']);

const OS_ENV_KEYS = Object.freeze([
	'PATH',
	'PATHEXT',
	'SystemRoot',
	'TEMP',
	'TMP',
	'USERPROFILE',
	'APPDATA',
	'LOCALAPPDATA'
]);
const MAX_CHILD_OUTPUT = 1024 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const require = createRequire(import.meta.url);
const WRANGLER_CLI = join(dirname(require.resolve('wrangler/package.json')), 'bin', 'wrangler.js');

export function stripJsonc(input) {
	return input
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/^\s*\/\/.*$/gm, '')
		.replace(/,\s*([}\]])/g, '$1');
}

export function parseArgs(argv) {
	const parsed = {
		outputDir: null,
		envFile: null,
		verifyManifest: null,
		activeInventory: null,
		legacySource: false
	};
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (index === 0 && arg === '--') continue;
		if (arg === '--legacy-source') {
			parsed.legacySource = true;
			continue;
		}
		if (!['--output-dir', '--env-file', '--verify-manifest', '--active-inventory'].includes(arg)) {
			throw new Error(`Argumen tidak diizinkan: ${arg}`);
		}
		const value = argv[index + 1];
		if (!value || value.startsWith('--')) throw new Error(`Nilai ${arg} wajib diisi`);
		index += 1;
		if (arg === '--output-dir') parsed.outputDir = value;
		if (arg === '--env-file') parsed.envFile = value;
		if (arg === '--verify-manifest') parsed.verifyManifest = value;
		if (arg === '--active-inventory') parsed.activeInventory = value;
	}
	if (parsed.verifyManifest && (parsed.outputDir || parsed.envFile || parsed.legacySource)) {
		throw new Error('--verify-manifest tidak dapat digabung dengan argumen ekspor');
	}
	if (!parsed.verifyManifest) {
		if (!parsed.outputDir)
			throw new Error('--output-dir absolut di luar repository/workspace wajib diisi');
		if (Boolean(parsed.activeInventory) === parsed.legacySource)
			throw new Error('Pilih tepat satu: --active-inventory atau --legacy-source');
		if (parsed.activeInventory && parsed.envFile)
			throw new Error('--env-file hanya untuk --legacy-source');
	}
	return parsed;
}

export function validateD1Config(configOrText) {
	const config =
		typeof configOrText === 'string' ? JSON.parse(stripJsonc(configOrText)) : configOrText;
	const databases = config?.d1_databases;
	if (!Array.isArray(databases) || databases.length !== 3) {
		throw new Error('Konfigurasi wajib memiliki tepat tiga D1 production shard');
	}
	const bindings = databases.map((entry) => String(entry?.binding ?? ''));
	if (
		new Set(bindings).size !== EXPECTED_BINDINGS.length ||
		!EXPECTED_BINDINGS.every((binding) => bindings.includes(binding))
	) {
		throw new Error('Set binding D1 tidak cocok dengan tiga binding production');
	}
	const names = databases.map((entry) => String(entry?.database_name ?? '').trim());
	const ids = databases.map((entry) => String(entry?.database_id ?? '').trim());
	if (names.some((name) => !name) || new Set(names).size !== 3) {
		throw new Error('Nama D1 wajib ada dan unik');
	}
	if (ids.some((id) => !UUID_PATTERN.test(id)) || new Set(ids).size !== 3) {
		throw new Error('Database ID D1 wajib berupa UUID unik');
	}
	return databases.map((entry) => ({
		binding: String(entry.binding),
		name: String(entry.database_name),
		id: String(entry.database_id)
	}));
}

function hasExactKeys(value, keys) {
	return (
		value &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		Object.keys(value).length === keys.length &&
		keys.every((key) => Object.hasOwn(value, key))
	);
}

/** The trusted inventory pins one active D1 identity per account; it contains references, never tokens. */
export async function loadActiveBackupInventory(inventoryFile, options = {}) {
	const path = await canonicalizeExternalPath(inventoryFile, { ...options, mustExist: true });
	const raw = await (options.fs?.readFile ?? readFile)(path, 'utf8');
	let inventory;
	try {
		inventory = JSON.parse(raw);
	} catch {
		throw new Error('Inventaris D1 aktif bukan JSON valid');
	}
	if (
		!hasExactKeys(inventory, ['schema', 'branches']) ||
		inventory.schema !== 'zatiaraspos-d1-active-inventory-v1' ||
		!hasExactKeys(inventory.branches, BRANCHES)
	)
		throw new Error('Inventaris wajib memuat tepat tiga cabang aktif');
	const result = BRANCHES.map((branch, index) => {
		const item = inventory.branches[branch];
		if (
			!hasExactKeys(item, ['account_id', 'database_id', 'token_env_file', 'token_env_key']) ||
			typeof item.account_id !== 'string' ||
			!/^[a-f0-9]{32}$/.test(item.account_id) ||
			typeof item.database_id !== 'string' ||
			!UUID_PATTERN.test(item.database_id) ||
			typeof item.token_env_file !== 'string' ||
			!isAbsolute(item.token_env_file) ||
			!['CLOUDFLARE_API_TOKEN', `BRANCH_CF_TOKEN_${branch.toUpperCase()}`].includes(
				item.token_env_key
			)
		)
			throw new Error(`Referensi D1 aktif tidak valid: ${branch}`);
		return {
			binding: EXPECTED_BINDINGS[index],
			name: `zatiaraspos-${branch}`,
			id: item.database_id.toLowerCase(),
			accountId: item.account_id,
			tokenEnvFile: item.token_env_file,
			tokenEnvKey: item.token_env_key
		};
	});
	if (
		new Set(result.map((item) => item.id)).size !== BRANCHES.length ||
		new Set(result.map((item) => item.accountId)).size !== BRANCHES.length
	)
		throw new Error('D1 aktif wajib berada pada tiga akun dan ID database yang berbeda');
	return result;
}

export async function loadAllowlistedEnv(envFile, keys, { processEnv = process.env } = {}) {
	const allowed = new Set(keys);
	const values = {};
	for (const key of keys) {
		if (typeof processEnv[key] === 'string' && processEnv[key]) values[key] = processEnv[key];
	}
	if (!envFile) return values;
	const text = await readFile(resolve(envFile), 'utf8');
	const seen = new Set();
	for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
		const line = rawLine.trim();
		if (!line || line.startsWith('#')) continue;
		const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
		if (!match) throw new Error(`Baris env tidak valid: ${index + 1}`);
		const [, key, rawValue] = match;
		if (!allowed.has(key)) continue;
		if (seen.has(key)) throw new Error(`Duplikat env key: ${key}`);
		seen.add(key);
		let value = rawValue.trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		if (!value) throw new Error(`Env key kosong: ${key}`);
		values[key] = value;
	}
	return values;
}

export function redactValues(value, secrets) {
	let output = String(value ?? '');
	for (const secret of Object.values(secrets ?? {})) {
		if (typeof secret === 'string' && secret) output = output.split(secret).join('[REDACTED]');
	}
	return output;
}

export function buildBackupChildEnv(secrets, processEnv = process.env) {
	const childEnv = {};
	for (const key of OS_ENV_KEYS) {
		if (typeof processEnv[key] === 'string' && processEnv[key]) childEnv[key] = processEnv[key];
	}
	for (const key of BACKUP_ENV_KEYS) {
		if (typeof secrets[key] === 'string' && secrets[key]) childEnv[key] = secrets[key];
	}
	return childEnv;
}

export function createRtkRunner({ spawn = spawnSync } = {}) {
	return async (args, { cwd = REPO_ROOT, env = {}, secrets = {} } = {}) => {
		if (args[0] !== 'pnpm' || args[1] !== 'exec' || args[2] !== 'wrangler' || args[3] !== 'd1') {
			throw new Error('Child command ditolak oleh allowlist RTK/Wrangler');
		}
		const operation = args[4];
		const allowed =
			operation === 'info'
				? !args.some((arg) => ['--remote', '--command', '--file'].includes(arg))
				: operation === 'export' &&
					args.includes('--remote') &&
					args.includes('--skip-confirmation') &&
					args.includes('--output');
		if (
			!allowed ||
			args.some((arg) => ['migrations', 'restore', 'delete', '--command'].includes(arg))
		) {
			throw new Error('Operasi D1 ditolak oleh allowlist backup');
		}
		// Machine-readable identity must not pass through pnpm lifecycle logs or RTK filters.
		const result = spawn('rtk', ['proxy', process.execPath, WRANGLER_CLI, ...args.slice(3)], {
			cwd,
			// SDK debug files otherwise retain the presigned full-database export URL.
			env: { ...env, WRANGLER_WRITE_LOGS: 'false' },
			shell: false,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			maxBuffer: MAX_CHILD_OUTPUT,
			windowsHide: true
		});
		const stdout = redactValues(result.stdout, secrets);
		// A failed export can include a presigned download URL, independent of the API token.
		const stderr = redactValues(result.stderr, secrets).replace(/https?:\/\/[^\s)"']+/g, '[URL]');
		if (result.error) throw new Error(redactValues(result.error.message, secrets));
		if (result.status !== 0) {
			throw new Error(`RTK/Wrangler gagal (${result.status}): ${stderr.slice(0, 500)}`);
		}
		return { stdout, stderr, status: result.status };
	};
}

function findInfoObject(value) {
	if (Array.isArray(value)) {
		for (const item of value) {
			const found = findInfoObject(item);
			if (found) return found;
		}
		return null;
	}
	if (!value || typeof value !== 'object') return null;
	const name = value.name ?? value.database_name;
	const id = value.uuid ?? value.id ?? value.database_id;
	const version = value.version ?? 'production';
	if (name && id) return { name: String(name), id: String(id), version: String(version) };
	for (const child of Object.values(value)) {
		const found = findInfoObject(child);
		if (found) return found;
	}
	return null;
}

export function parseAndVerifyInfo(stdout, expected) {
	let parsed;
	try {
		parsed = JSON.parse(String(stdout).trim());
	} catch {
		throw new Error('Output d1 info bukan JSON valid');
	}
	const info = findInfoObject(parsed);
	if (!info) throw new Error('Identitas D1 tidak ditemukan pada d1 info');
	if (info.name !== expected.name || info.id !== expected.id || info.version !== 'production') {
		throw new Error(`Identitas D1 ${expected.binding} tidak cocok dengan production config`);
	}
	return info;
}
