import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WIPE_TABLES } from './wipe-branch-history.mjs';
import { drillFixtureBaselineOptions, drillFixtureSql } from './test-fixtures/drill-dump.mjs';
import { drillDatabaseIdentity } from './restore-drill-local.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
export const SQL = drillFixtureSql();

export function expectedState(db) {
	return Object.fromEntries(
		WIPE_TABLES.map((table) => [
			table,
			{
				columns: db
					.prepare(`PRAGMA table_info(${table})`)
					.all()
					.map((c) => c.name),
				rows: db
					.prepare(`SELECT * FROM ${table} WHERE cabang_id='samarinda'`)
					.all()
					.map((row) => ({ ...row }))
			}
		])
	);
}

export async function backupFixture(toy = false) {
	const dir = mkdtempSync(join(tmpdir(), 'wipe trusted & fixture '));
	try {
		const bindings = ['DB_SAMARINDA_GROUP', 'DB_BALIKPAPAN_GROUP', 'DB_BERAU_GROUP'];
		const shards = bindings.map((binding, index) => {
			const identity = drillDatabaseIdentity(binding);
			const branch = ['samarinda', 'balikpapan', 'berau'][index];
			const content = toy ? `CREATE TABLE t${index}(x);\n` : drillFixtureSql(undefined, branch);
			const file = `db_${index}.sql`;
			writeFileSync(join(dir, file), content);
			return {
				binding,
				name: identity.name,
				database_id: identity.id,
				version: 'production',
				file,
				bytes: Buffer.byteLength(content),
				sha256: hash(content)
			};
		});
		const path = join(dir, 'manifest.json');
		writeFileSync(path, JSON.stringify({ schema: 'zatiaraspos-d1-backup-v1', shards }));
		writeFileSync(join(dir, 'COMPLETE'), 'verified\n');
		const options = await drillFixtureBaselineOptions(readFileSync(join(dir, 'db_0.sql'), 'utf8'));
		const baselineFile = join(dir, 'approved.json');
		writeFileSync(baselineFile, options.baseline.text);
		const db = new DatabaseSync(':memory:');
		try {
			db.exec(SQL);
			return {
				dir,
				path,
				baselineFile,
				baselineSha256: options.baseline.approvedSha256,
				source: expectedState(db),
				counts: Object.fromEntries(
					WIPE_TABLES.map((table) => [
						table,
						db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n
					])
				)
			};
		} finally {
			db.close();
		}
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

export const argsFor = (f, apply = false) => ({
	branch: 'samarinda',
	backupManifest: f.path,
	baselineFile: f.baselineFile,
	baselineSha256: f.baselineSha256,
	apply,
	confirm: apply ? 'samarinda' : undefined
});

export function fakeExecutor(counts, seen = []) {
	return (_binding, sql) => {
		seen.push(sql);
		return { n: counts[sql.match(/FROM (\w+)/)?.[1]] ?? 0 };
	};
}
