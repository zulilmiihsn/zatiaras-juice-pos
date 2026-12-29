import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildWipeSql, WIPE_MAX_SQL_BYTES, WIPE_TABLES } from './wipe-branch-history.mjs';
import { captureDrillParity, copyToD1 } from './restore-drill-local.mjs';
import { wranglerInvocation } from './wrangler-cli.mjs';
import { backupFixture, expectedState, SQL } from './wipe-branch-history-test-fixtures.mjs';

export async function registerWipeRuntimeTests() {
	await test('source caps fail closed rather than partial wipe', () => {
		const db = new DatabaseSync(':memory:');
		try {
			db.exec(SQL);
			const s = expectedState(db);
			s.buku_kas.rows[0].deskripsi = 'x'.repeat(WIPE_MAX_SQL_BYTES);
			assert.throws(() => buildWipeSql('samarinda', s), /WIPE_BUDGET_BLOCKED/);
			assert.throws(() => buildWipeSql('jakarta', s), /branch wajib/);
			assert.throws(() => buildWipeSql('samarinda'), /source inventory wajib/);
		} finally {
			db.close();
		}
	});
	await test('actual SQL guards archive created AFTER preflight inside transaction', () => {
		const db = new DatabaseSync(':memory:');
		try {
			db.exec(SQL);
			const plan = buildWipeSql('samarinda', expectedState(db));
			db.exec(
				"INSERT INTO archive_jobs(id,cabang_id,before_year,cutoff,status,owner_token,lease_expires_at,created_at,updated_at) VALUES('race-archive','samarinda',2025,'2025-01-01','claimed','owner',9999999999999,'2026-01-01','2026-01-01')"
			);
			const before = JSON.stringify(expectedState(db));
			assert.throws(() => db.exec(plan.sql), /malformed JSON/);
			if (db.isTransaction) db.exec('ROLLBACK');
			assert.equal(JSON.stringify(expectedState(db)), before);
		} finally {
			db.close();
		}
	});
	await test('same-count field change after backup cannot be wiped as backed up', () => {
		const db = new DatabaseSync(':memory:');
		try {
			db.exec(SQL);
			const plan = buildWipeSql('samarinda', expectedState(db));
			db.exec("UPDATE buku_kas SET deskripsi='NEW_UNBACKED_VALUE' WHERE id='bk1'");
			const before = JSON.stringify(expectedState(db));
			assert.throws(() => db.exec(plan.sql), /malformed JSON/);
			if (db.isTransaction) db.exec('ROLLBACK');
			assert.equal(JSON.stringify(expectedState(db)), before);
		} finally {
			db.close();
		}
	});
	await test('actual SQLite/D1 middle/end rollback, full-field guards, sibling and protected catalog preserved', async () => {
		const { getPlatformProxy } = await import('wrangler');
		for (const backend of ['SQLite', 'D1']) {
			const mem = new DatabaseSync(':memory:');
			let proxy;
			try {
				mem.exec(SQL);
				mem.exec(
					"INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal,created_at,updated_at) VALUES('sibling','berau','2025-01-01','catat','in','pendapatan_usaha',4321,'2025-01-01','2025-01-01');"
				);
				let adapter, batch;
				if (backend === 'D1') {
					proxy = await getPlatformProxy({
						configPath: 'wrangler.pages.jsonc',
						persist: false,
						remoteBindings: false
					});
					const db = proxy.env.DB_SAMARINDA_GROUP;
					await copyToD1(mem, db);
					adapter = { all: async (sql) => (await db.prepare(sql).all()).results };
					batch = (sql) => db.batch(sql.map((query) => db.prepare(query)));
				} else {
					adapter = { all: (sql) => mem.prepare(sql).all() };
					batch = async (sql) => {
						mem.exec('BEGIN');
						try {
							for (const query of sql) mem.prepare(query).all();
							mem.exec('COMMIT');
						} catch (error) {
							mem.exec('ROLLBACK');
							throw error;
						}
					};
				}
				const plan = buildWipeSql('samarinda', expectedState(mem));
				const before = await captureDrillParity(adapter);
				for (const position of [
					plan.statements.findIndex((sql) => sql.startsWith('DELETE')) + 4,
					plan.statements.length
				]) {
					const bad = [...plan.statements];
					bad.splice(position, 0, "SELECT json('INJECTED_WIPE_FAILURE')");
					await assert.rejects(batch(bad), /malformed JSON|D1_ERROR/);
					assert.deepEqual(await captureDrillParity(adapter), before, backend);
				}
				await batch(["UPDATE buku_kas SET deskripsi='NEW_UNBACKED_VALUE' WHERE id='bk1'"]);
				const changed = await captureDrillParity(adapter);
				await assert.rejects(batch(plan.statements), /malformed JSON|D1_ERROR/);
				assert.deepEqual(
					await captureDrillParity(adapter),
					changed,
					'same count/all-field race must not delete'
				);
				await batch(["UPDATE buku_kas SET deskripsi=NULL WHERE id='bk1'"]);
				const outcomes = await Promise.allSettled([batch(plan.statements), batch(plan.statements)]);
				assert.equal(
					outcomes.filter((outcome) => outcome.status === 'fulfilled').length,
					1,
					'Only one concurrent intent can delete'
				);
				assert.equal(outcomes.filter((outcome) => outcome.status === 'rejected').length, 1);
				for (const table of WIPE_TABLES)
					assert.equal(
						(await adapter.all(`SELECT COUNT(*) AS n FROM ${table} WHERE cabang_id='samarinda'`))[0]
							.n,
						0
					);
				assert.equal(
					(await adapter.all("SELECT nominal FROM buku_kas WHERE id='sibling'"))[0].nominal,
					4321
				);
				const after = await captureDrillParity(adapter);
				for (const table of Object.keys(before).filter((table) => !WIPE_TABLES.includes(table)))
					assert.deepEqual(after[table], before[table], `${backend} preserved ${table}`);
				await assert.rejects(batch(plan.statements), /malformed JSON|D1_ERROR/);
				assert.deepEqual(
					await captureDrillParity(adapter),
					after,
					'Stale second/concurrent intent fails without deleting future rows'
				);
			} finally {
				if (proxy) await proxy.dispose();
				mem.close();
			}
		}
	});
	await test('actual owned local CLI dry-run and immutable atomic wipe with literal paths', async () => {
		const f = await backupFixture();
		try {
			const persist = join(f.dir, 'owned state & local');
			const setup = wranglerInvocation([
				'd1',
				'execute',
				'DB_SAMARINDA_GROUP',
				'--local',
				'--persist-to',
				persist,
				'--config',
				'wrangler.pages.jsonc',
				`--file=${join(f.dir, 'db_0.sql')}`,
				'--yes'
			]);
			const seeded = spawnSync(setup.command, setup.args, { ...setup.options, timeout: 120000 });
			assert.equal(seeded.status, 0, seeded.stderr);
			const args = [
				'scripts/wipe-branch-history.mjs',
				'--branch',
				'samarinda',
				'--backup-manifest',
				f.path,
				'--expect-baseline',
				f.baselineFile,
				'--expect-baseline-sha256',
				f.baselineSha256,
				'--local',
				'--persist-to',
				persist
			];
			const dry = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 120000 });
			assert.equal(dry.status, 0, dry.stderr);
			assert.match(dry.stdout, /DRY-RUN selesai/);
			const command = (sql) => {
				const invocation = wranglerInvocation([
					'd1',
					'execute',
					'DB_SAMARINDA_GROUP',
					'--local',
					'--persist-to',
					persist,
					'--config',
					'wrangler.pages.jsonc',
					'--command',
					sql,
					'--json'
				]);
				const result = spawnSync(invocation.command, invocation.args, invocation.options);
				assert.equal(result.status, 0, result.stderr);
				return JSON.parse(result.stdout)[0].results;
			};
			command(
				"CREATE TRIGGER fail_owned_late_wipe AFTER DELETE ON buku_kas BEGIN SELECT RAISE(ABORT,'OWNED_LATE_WIPE'); END;"
			);
			const failed = spawnSync(process.execPath, [...args, '--apply', '--confirm', 'samarinda'], {
				encoding: 'utf8',
				timeout: 120000
			});
			assert.equal(failed.status, 1);
			assert.ok(!failed.stdout.includes('SELESAI'));
			assert.deepEqual(
				command(
					'SELECT (SELECT COUNT(*) FROM buku_kas) AS bk,(SELECT COUNT(*) FROM transaksi_kasir) AS tk,(SELECT COUNT(*) FROM bahan_mutasi) AS bm'
				),
				[{ bk: 2, tk: 2, bm: 1 }],
				'Actual Wrangler file must roll earlier deletions back'
			);
			command('DROP TRIGGER fail_owned_late_wipe');
			const applied = spawnSync(process.execPath, [...args, '--apply', '--confirm', 'samarinda'], {
				encoding: 'utf8',
				timeout: 120000
			});
			assert.equal(applied.status, 0, applied.stderr);
			assert.match(applied.stdout, /SELESAI: semua tabel target terbaca ulang 0/);
			const query = wranglerInvocation([
				'd1',
				'execute',
				'DB_SAMARINDA_GROUP',
				'--local',
				'--persist-to',
				persist,
				'--config',
				'wrangler.pages.jsonc',
				'--command',
				'SELECT COUNT(*) AS n FROM buku_kas',
				'--json'
			]);
			const result = spawnSync(query.command, query.args, query.options);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(JSON.parse(result.stdout)[0].results[0].n, 0);
		} finally {
			rmSync(f.dir, { recursive: true, force: true });
		}
	});
}
