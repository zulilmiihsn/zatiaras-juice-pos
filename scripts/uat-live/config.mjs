import { resolve } from 'node:path';

export const UAT_PRODUCT_ID = 'uat-produk-es-teh';

export const UAT_ENV_KEYS = Object.freeze([
	'UAT_PASSWORD',
	'UAT_KASIR_PASSWORD',
	'UAT_OWNER_PASSWORD',
	'UAT_KASIR_USERNAME',
	'UAT_OWNER_USERNAME',
	'CLOUDFLARE_API_TOKEN',
	'CLOUDFLARE_ACCOUNT_ID'
]);

export const OS_ENV_KEYS = Object.freeze([
	'PATH',
	'PATHEXT',
	'SystemRoot',
	'TEMP',
	'TMP',
	'USERPROFILE',
	'APPDATA',
	'LOCALAPPDATA'
]);

export const BRANCH_BINDINGS = Object.freeze({
	samarinda: 'DB_SAMARINDA_GROUP',
	balikpapan: 'DB_BALIKPAPAN_GROUP',
	berau: 'DB_BERAU_GROUP'
});

export const IDEMPOTENCY_PATTERN = /^uat-live-[0-9]{13}-[0-9a-f]{16}$/;

export const MAX_CHILD_OUTPUT = 1024 * 1024;

export class HumanNeededError extends Error {
	constructor(reason) {
		super(`human_needed: ${reason}`);
		this.name = 'HumanNeededError';
		this.code = 'HUMAN_NEEDED';
	}
}

export function normalizeForCompare(value) {
	const normalized = resolve(value).replace(/[\\/]+$/, '');
	return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function parseCliArgs(argv) {
	const options = {
		live: false,
		baseUrl: null,
		branch: null,
		envFile: null,
		journalDir: null,
		selfTest: false,
		cleanupOnly: false
	};
	const valued = new Set(['--base-url', '--branch', '--env-file', '--journal-dir']);
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === '--live') options.live = true;
		else if (arg === '--self-test') options.selfTest = true;
		else if (arg === '--cleanup-only') options.cleanupOnly = true;
		else if (valued.has(arg)) {
			const value = argv[index + 1];
			if (!value || value.startsWith('--')) throw new Error(`Nilai ${arg} wajib diisi`);
			index += 1;
			if (arg === '--base-url') options.baseUrl = value;
			if (arg === '--branch') options.branch = value;
			if (arg === '--env-file') options.envFile = value;
			if (arg === '--journal-dir') options.journalDir = value;
		} else throw new Error(`Argumen tidak diizinkan: ${arg}`);
	}
	if (options.selfTest && argv.length !== 1) {
		throw new Error('--self-test harus dijalankan sendiri');
	}
	return options;
}

export function buildMinimalChildEnv(secrets, processEnv = process.env) {
	const childEnv = {};
	for (const key of OS_ENV_KEYS) {
		if (typeof processEnv[key] === 'string' && processEnv[key]) childEnv[key] = processEnv[key];
	}
	for (const key of UAT_ENV_KEYS) {
		if (typeof secrets[key] === 'string' && secrets[key]) childEnv[key] = secrets[key];
	}
	return childEnv;
}

export function requireSecrets(secrets) {
	for (const key of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) {
		if (!secrets[key]) throw new Error(`${key} wajib diisi`);
	}
	if (!secrets.UAT_KASIR_PASSWORD && !secrets.UAT_PASSWORD) {
		throw new Error('UAT_KASIR_PASSWORD wajib diisi');
	}
	if (!secrets.UAT_OWNER_PASSWORD && !secrets.UAT_PASSWORD) {
		throw new Error('UAT_OWNER_PASSWORD wajib diisi');
	}
}

export function validateOptions(options) {
	if (!options.live) throw new Error('Mutasi production memerlukan --live');
	if (!options.baseUrl) throw new Error('--base-url wajib diisi');
	const url = new URL(options.baseUrl);
	if (url.protocol !== 'https:') throw new Error('--base-url production wajib HTTPS');
	if (!options.branch || !BRANCH_BINDINGS[options.branch]) {
		throw new Error('--branch tidak termasuk allowlist');
	}
	if (!options.journalDir) throw new Error('--journal-dir absolut di luar workspace wajib diisi');
	return { ...options, baseUrl: url.origin };
}
