import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validateD1Config } from './d1-backup.mjs';
import { BRANCH_GROUPS } from '../src/lib/server/branchResolver.ts';

const directory = new URL('../drizzle/', import.meta.url);
const contracts = new Map();

export const DRILL_TABLE_SQL = `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT GLOB '_cf_*' ORDER BY name`;
export const DRILL_SCHEMA_SQL = `SELECT type,name,tbl_name,sql FROM sqlite_master WHERE type IN ('table','index','trigger') AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT GLOB '_cf_*' ORDER BY type,name`;
export const drillIdentifier = (value) => `"${String(value).replaceAll('"', '""')}"`;

export const failDrill = (name, detail) => {
	throw new Error(`DRILL FAIL ${name}: ${detail}`);
};

export const drillSha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hashPattern = /^[0-9a-f]{64}$/;

export function canonicalSql(sql) {
	// Whitespace/casing outside quoted values is irrelevant; literal defaults must stay exact.
	// A backtick/bracket-quoted plain identifier is the same object as bare x (production
	// DDL applied by hand differs from drizzle output only in this quoting). Double quotes stay
	// exact: SQLite may read "x" as a string literal (DQS), e.g. DEFAULT "CURRENT_TIMESTAMP".
	return (
		String(sql).match(/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[\w]+|[^\s]/g) ?? []
	)
		.map((token) => {
			const quoted = /^(?:`([A-Za-z_]\w*)`|\[([A-Za-z_]\w*)\])$/.exec(token);
			if (quoted) return (quoted[1] ?? quoted[2]).toLowerCase();
			return /^[\w]+$/.test(token) ? token.toLowerCase() : token;
		})
		.join(' ');
}

/** Derive complete schema and version from verified canonical migrations, not a two-table allowlist. */
export function loadDrillContract(expectedMigration) {
	const journal = JSON.parse(readFileSync(new URL('meta/_journal.json', directory), 'utf8'));
	const manifest = JSON.parse(readFileSync(new URL('meta/manifest.json', directory), 'utf8'));
	const names = journal.entries.map((entry) => `${entry.tag}.sql`);
	const end = expectedMigration ? names.indexOf(expectedMigration) + 1 : names.length;
	if (!end) failDrill('migrasi', 'target migrasi tidak dikenal');
	const files = names.slice(0, end);
	const target = files.at(-1);
	if (contracts.has(target)) return contracts.get(target);
	const db = new DatabaseSync(':memory:');
	try {
		for (const file of files) {
			const bytes = readFileSync(new URL(file, directory));
			if (createHash('sha256').update(bytes).digest('hex') !== manifest[file])
				failDrill('migrasi', `checksum sumber migrasi berbeda: ${file}`);
			db.exec(bytes.toString('utf8'));
		}
		const tables = db
			.prepare(DRILL_TABLE_SQL)
			.all()
			.map((row) => String(row.name));
		const columns = Object.fromEntries(
			tables.map((name) => [
				name,
				db
					.prepare(`PRAGMA table_info(${drillIdentifier(name)})`)
					.all()
					.map((c) => String(c.name))
			])
		);
		const objects = db
			.prepare(DRILL_SCHEMA_SQL)
			.all()
			.map((row) => ({ key: `${row.type}:${row.name}`, sql: canonicalSql(row.sql) }));
		const contract = { files, target, tables, columns, objects };
		contracts.set(target, contract);
		return contract;
	} finally {
		db.close();
	}
}

/** Block SQL capable of escaping the in-memory database; do not inspect quoted business text. */
export function assertSafeDrillSql(sql) {
	const executable = sql.replace(
		/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\//g,
		' '
	);
	if (/\b(?:ATTACH|DETACH|VACUUM|load_extension)\b/i.test(executable))
		failDrill('safety', 'dump mengandung operasi file/extension yang tidak diizinkan');
}

export function drillDatabaseIdentity(binding) {
	const identity = validateD1Config(
		readFileSync(new URL('../wrangler.pages.jsonc', import.meta.url), 'utf8')
	).find((database) => database.binding === binding);
	if (!identity) failDrill('baseline', 'shard target wajib valid');
	return identity;
}

/** The approved hash is an out-of-band trust anchor, never recomputed from the candidate dump. */
export function validateDrillBaseline(
	options,
	contract = loadDrillContract(options.expectedMigration)
) {
	const input = options.baseline;
	if (!input || typeof input.text !== 'string' || !hashPattern.test(input.approvedSha256 ?? ''))
		failDrill('baseline', 'baseline eksternal dan SHA-256 approved wajib diberikan');
	if (drillSha256(input.text) !== input.approvedSha256)
		failDrill('baseline', 'SHA-256 baseline berbeda dari approved reference');
	let baseline;
	try {
		baseline = JSON.parse(input.text);
	} catch {
		failDrill('baseline', 'JSON baseline tidak valid');
	}
	if (
		!isRecord(baseline) ||
		baseline.schema !== 'zatiaraspos-drill-baseline-v1' ||
		!isRecord(baseline.database) ||
		!isRecord(baseline.source) ||
		!isRecord(baseline.tables)
	)
		failDrill('baseline', 'schema baseline tidak valid');
	const identity = options.databaseIdentity;
	if (
		!identity ||
		!['binding', 'name', 'id'].every(
			(field) => typeof identity[field] === 'string' && identity[field] === baseline.database[field]
		) ||
		!Object.hasOwn(BRANCH_GROUPS, identity.binding)
	)
		failDrill('baseline', 'identity baseline tidak cocok dengan target');
	const configured = drillDatabaseIdentity(identity.binding);
	if (!['binding', 'name', 'id'].every((field) => identity[field] === configured[field]))
		failDrill('baseline', 'identity target berbeda dari konfigurasi canonical');
	if (baseline.migration !== contract.target)
		failDrill('baseline', 'migration baseline tidak cocok dengan target eksplisit');
	const source = options.sourceIdentity;
	if (
		!Number.isSafeInteger(baseline.source.bytes) ||
		baseline.source.bytes <= 0 ||
		!hashPattern.test(baseline.source.sha256 ?? '') ||
		!source ||
		source.bytes !== baseline.source.bytes ||
		source.sha256 !== baseline.source.sha256
	)
		failDrill('baseline', 'bytes/SHA-256 source tidak cocok dengan baseline');
	for (const name of [...contract.tables, 'd1_migrations'])
		if (!Object.hasOwn(baseline.tables, name))
			failDrill('baseline', 'inventory tabel wajib tidak lengkap');
	for (const value of Object.values(baseline.tables))
		if (
			!isRecord(value) ||
			!Number.isSafeInteger(value.count) ||
			value.count < 0 ||
			!hashPattern.test(value.sha256 ?? '')
		)
			failDrill('baseline', 'count/hash inventory tidak valid');
	return baseline;
}

export function loadDrillBaseline(file, approvedSha256, sourceBytes, binding, expectedMigration) {
	if (!file || !approvedSha256)
		failDrill('baseline', '--expect-baseline dan --expect-baseline-sha256 wajib diberikan');
	const options = {
		expectedMigration,
		baseline: { text: readFileSync(resolve(file), 'utf8'), approvedSha256 },
		databaseIdentity: drillDatabaseIdentity(binding),
		sourceIdentity: { bytes: sourceBytes.byteLength, sha256: drillSha256(sourceBytes) }
	};
	validateDrillBaseline(options);
	return options;
}

/** .sql path, exact UTF-8 (no lossy rewrite), non-empty, no file/extension escapes. */
export function decodeVerifiedSql(sqlFile, bytes) {
	if (!String(sqlFile).endsWith('.sql')) throw new Error('File sumber harus .sql');
	const sql = bytes.toString('utf8');
	if (!Buffer.from(sql, 'utf8').equals(bytes))
		throw new Error('Source bukan UTF-8 utuh; recovery ditolak tanpa rewrite bytes');
	if (!sql.trim()) throw new Error('File sumber kosong. Hentikan.');
	assertSafeDrillSql(sql);
	return sql;
}
