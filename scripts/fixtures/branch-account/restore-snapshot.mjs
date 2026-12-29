import {
	captureDrillParity,
	drillIdentifier,
	copyToD1,
	assertDrillParity
} from '../../restore-drill-local.mjs';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';

export function d1Adapter(db) {
	return { all: async (sql) => (await db.prepare(sql).all()).results };
}

/** Mirrors the staging export/replay assertions on synthetic, local D1 only. */
export async function restoreOwnedSnapshot(source, target) {
	const adapter = d1Adapter(source);
	const before = await captureDrillParity(adapter);
	const snapshot = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
	try {
		const objects = await adapter.all(
			"SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY type,name"
		);
		for (const type of ['table', 'index'])
			for (const object of objects.filter((o) => o.type === type)) snapshot.exec(object.sql);
		for (const table of Object.keys(before)) {
			const identifier = drillIdentifier(table);
			const columns = snapshot
				.prepare(`PRAGMA table_info(${identifier})`)
				.all()
				.map((c) => c.name);
			const insert = snapshot.prepare(
				`INSERT INTO ${identifier} (${columns.map(drillIdentifier).join(',')}) VALUES (${columns.map(() => '?').join(',')})`
			);
			for (const row of await adapter.all(`SELECT * FROM ${identifier}`))
				insert.run(...columns.map((column) => row[column]));
		}
		for (const object of objects.filter((o) => o.type === 'trigger')) snapshot.exec(object.sql);
		assert.equal(snapshot.prepare('PRAGMA foreign_key_check').all().length, 0);
		await copyToD1(snapshot, target);
		assertDrillParity(before, await captureDrillParity(d1Adapter(target)));
	} finally {
		snapshot.close();
	}
}
