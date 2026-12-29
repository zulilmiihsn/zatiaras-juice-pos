import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkDrillDatabase as checkDatabase } from './restore-drill-local.mjs';
import { drillFixtureBaselineOptions, drillFixtureSql } from './test-fixtures/drill-dump.mjs';

// Reference stays captured before mutations; never derive expectations from a corrupt adapter.
export function checkDrillDatabase(adapter, scope = 'full', options = {}) {
	return checkDatabase(adapter, scope, { ...adapter.baselineOptions, ...options });
}

export function memAdapter() {
	const db = new DatabaseSync(':memory:');
	return {
		db,
		all: (sql) => db.prepare(sql).all(),
		get: (sql) => db.prepare(sql).get(),
		close: () => db.close()
	};
}

export async function withFixture(action, migration) {
	const a = memAdapter();
	try {
		const sql = drillFixtureSql(migration);
		a.db.exec(sql);
		a.baselineOptions = await drillFixtureBaselineOptions(sql, migration, 'DB_SAMARINDA_GROUP', a);
		return await action(a);
	} finally {
		a.close();
	}
}

export function injectLegacyCorruption(a, sql) {
	// Historical corrupt rows can predate guards. Restore every trigger before invoking the checker.
	const triggers = a.all(`SELECT name,sql FROM sqlite_master WHERE type='trigger'`);
	try {
		for (const trigger of triggers)
			a.db.exec(`DROP TRIGGER "${String(trigger.name).replaceAll('"', '""')}"`);
		a.db.exec(sql);
	} finally {
		for (const trigger of triggers) a.db.exec(trigger.sql);
	}
}

export async function temporaryDump(sql = drillFixtureSql(), referenceOptions) {
	const dir = mkdtempSync(join(tmpdir(), 'zatiaras-drill-cli-test-'));
	const file = join(dir, 'fixture.sql');
	try {
		const options = referenceOptions ?? (await drillFixtureBaselineOptions(sql));
		const baselineFile = join(dir, 'approved-baseline.json');
		writeFileSync(file, sql);
		writeFileSync(baselineFile, options.baseline.text);
		return {
			file,
			baselineFile,
			options,
			args: [
				'--shard',
				options.databaseIdentity.binding,
				'--expect-baseline',
				baselineFile,
				'--expect-baseline-sha256',
				options.baseline.approvedSha256
			],
			close: () => rmSync(dir, { recursive: true, force: true })
		};
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

export function changedBaseline(options, mutate) {
	const baseline = JSON.parse(options.baseline.text);
	mutate(baseline);
	const text = JSON.stringify(baseline);
	return {
		...options,
		baseline: { text, approvedSha256: createHash('sha256').update(text).digest('hex') }
	};
}
