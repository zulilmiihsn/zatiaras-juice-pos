import { spawnSync } from 'node:child_process';
import { REPO_ROOT, redactValues, CONFIG_FILE, parseAndVerifyInfo } from '../d1-backup.mjs';
import { MAX_CHILD_OUTPUT, BRANCH_BINDINGS, IDEMPOTENCY_PATTERN } from './config.mjs';
import { rows } from './http.mjs';
import { wranglerInvocation } from '../wrangler-cli.mjs';

export function createUatRunner({ spawn = spawnSync } = {}) {
	return async (args, { cwd = REPO_ROOT, env = {}, secrets = {} } = {}) => {
		if (args[0] !== 'pnpm' || args[1] !== 'exec' || args[2] !== 'wrangler' || args[3] !== 'd1') {
			throw new Error('Child UAT ditolak: wajib Wrangler D1');
		}
		const operation = args[4];
		if (!['info', 'execute'].includes(operation)) {
			throw new Error('Child UAT ditolak oleh allowlist');
		}
		if (operation === 'execute') {
			const commandIndex = args.indexOf('--command');
			const sql = commandIndex >= 0 ? String(args[commandIndex + 1] ?? '') : '';
			if (
				!args.includes('--remote') ||
				!args.includes('--json') ||
				!/^SELECT\s+transaction_id,\s*id\s+FROM\s+buku_kas\s+WHERE\s+cabang_id\s*=\s*'[^']+'\s+AND\s+idempotency_key\s*=\s*'[^']+'\s+LIMIT\s+2;$/i.test(
					sql
				) ||
				/\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|PRAGMA|ATTACH|REPLACE)\b/i.test(sql)
			) {
				throw new Error('SQL UAT ditolak: hanya SELECT fixed yang diizinkan');
			}
		}
		const run = wranglerInvocation(args.slice(3));
		const result = spawn(run.command, run.args, {
			cwd,
			env,
			shell: false,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			maxBuffer: MAX_CHILD_OUTPUT,
			windowsHide: true
		});
		const stdout = redactValues(result.stdout, secrets);
		const stderr = redactValues(result.stderr, secrets);
		if (result.error) throw new Error(redactValues(result.error.message, secrets));
		if (result.status !== 0) {
			throw new Error(`Wrangler UAT gagal (${result.status}): ${stderr.slice(0, 500)}`);
		}
		return { status: result.status, stdout, stderr };
	};
}

export function fixedLookupSql(branch, idempotencyKey) {
	if (!BRANCH_BINDINGS[branch]) throw new Error('Branch lookup tidak diizinkan');
	if (!IDEMPOTENCY_PATTERN.test(idempotencyKey)) {
		throw new Error('Idempotency key lookup tidak valid');
	}
	return `SELECT transaction_id, id FROM buku_kas WHERE cabang_id = '${branch}' AND idempotency_key = '${idempotencyKey}' LIMIT 2;`;
}

export async function lookupByIdempotency({
	journal,
	config,
	runner,
	childEnv,
	secrets,
	repoRoot = REPO_ROOT
}) {
	const binding = BRANCH_BINDINGS[journal.branch];
	const database = config.find((entry) => entry.binding === binding);
	if (
		!database ||
		journal.configured_database_name !== database.name ||
		journal.configured_database_id !== database.id
	) {
		throw new Error('Identitas shard journal tidak cocok');
	}
	const info = await runner(
		['pnpm', 'exec', 'wrangler', 'd1', 'info', database.name, '--config', CONFIG_FILE, '--json'],
		{ cwd: repoRoot, env: childEnv, secrets }
	);
	parseAndVerifyInfo(info.stdout, database);
	const query = fixedLookupSql(journal.branch, journal.idempotency_key);
	const result = await runner(
		[
			'pnpm',
			'exec',
			'wrangler',
			'd1',
			'execute',
			database.name,
			'--config',
			CONFIG_FILE,
			'--remote',
			'--json',
			'--command',
			query
		],
		{ cwd: repoRoot, env: childEnv, secrets }
	);
	let parsed;
	try {
		parsed = JSON.parse(String(result.stdout).trim());
	} catch {
		throw new Error('Output lookup D1 bukan JSON valid');
	}
	const lookupRows =
		Array.isArray(parsed) && parsed.length === 1 && Array.isArray(parsed[0]?.results)
			? parsed[0].results
			: rows(parsed);
	const found = lookupRows.map((entry) => ({
		transaction_id: String(entry.transaction_id ?? ''),
		id: String(entry.id ?? '')
	}));
	if (found.length > 1) throw new Error('Lookup D1 ambigu: lebih dari satu row');
	if (found.length === 1 && (!found[0].transaction_id || !found[0].id)) {
		throw new Error('Lookup D1 mengembalikan identity tidak lengkap');
	}
	return found[0] ?? null;
}
