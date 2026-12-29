import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
	assertDrillParity,
	assertSafeDrillSql,
	canonicalSql,
	captureDrillParity,
	loadDrillContract,
	main
} from './restore-drill-local.mjs';
import { drillFixtureBaselineOptions, drillFixtureSql } from './test-fixtures/drill-dump.mjs';
import {
	changedBaseline,
	checkDrillDatabase,
	temporaryDump,
	withFixture
} from './restore-drill-local-test-helpers.mjs';

export async function registerRestoreDrillD1Tests() {
	await test('checker menerima adapter async yang dipakai CLI D1', async () =>
		withFixture(async (a) => {
			const report = await checkDrillDatabase(
				{
					all: async (sql) => a.all(sql),
					get: async (sql) => a.get(sql)
				},
				'full',
				a.baselineOptions
			);
			assert.ok(report.checks.some((c) => c.name === 'counter'));
		}));
	await test('parity seluruh field mendeteksi perubahan nominal meskipun count sama', async () =>
		withFixture(async (a) => {
			const before = await captureDrillParity(a);
			assertDrillParity(before, await captureDrillParity(a));
			a.db.exec(
				`UPDATE buku_kas SET nominal=50000 WHERE id='bk1'; UPDATE transaksi_kasir SET nominal=50000,harga=25000,harga_dasar=25000 WHERE id='tk1';`
			);
			await assert.rejects(checkDrillDatabase(a), /baseline.*counts\/field hashes/);
			assert.throws(() => assertDrillParity(before, {}), /parity/);
			const after = await captureDrillParity(a);
			assert.equal(after.buku_kas.count, before.buku_kas.count);
			assert.notEqual(after.buku_kas.sha256, before.buku_kas.sha256);
			assert.throws(() => assertDrillParity(before, after), /parity/);
		}));
	await test('target historis harus eksplisit dan ledger tepat, bukan upgrade diam-diam', async () =>
		withFixture(async (a) => {
			await assert.rejects(
				checkDrillDatabase(a),
				/DRILL FAIL schema: tabel aplikasi hilang: archive_restore_jobs/
			);
			const report = await checkDrillDatabase(a, 'full', {
				expectedMigration: '0040_profil_unique_username.sql'
			});
			assert.equal(report.target, '0040_profil_unique_username.sql');
		}, '0040_profil_unique_username.sql'));
	await test('dump tidak boleh ATTACH/VACUUM file; kata dalam catatan tetap sah', () => {
		assert.throws(() => assertSafeDrillSql(`ATTACH DATABASE 'external.db' AS external;`), /safety/);
		assert.throws(() => assertSafeDrillSql(`VACUUM INTO 'external.db';`), /safety/);
		assert.doesNotThrow(() =>
			assertSafeDrillSql(`INSERT INTO note VALUES('Please ATTACH an invoice'); -- VACUUM`)
		);
	});
	await test('kontrak kolom POS diturunkan dari migrasi aktual', () => {
		const { columns } = loadDrillContract();
		assert.ok(columns.buku_kas.includes('receipt_snapshot'));
		assert.ok(columns.transaksi_kasir.includes('buku_kas_id'));
	});
	await test('CLI --d1 asli memuat dump lengkap lalu menjalankan checker dan parity', async () => {
		const fixture = await temporaryDump();
		try {
			const result = spawnSync(
				process.execPath,
				['scripts/restore-drill-local.mjs', '--file', fixture.file, ...fixture.args, '--d1'],
				{ encoding: 'utf8', timeout: 120000 }
			);
			assert.equal(result.status, 0, result.stderr + result.stdout);
			assert.match(result.stdout, /PASS.*workerd D1/);
			assert.match(result.stdout, /parity/);
		} finally {
			fixture.close();
		}
	});
	await test('actual D1 baseline parity covers blob bytes and deterministic inventory key order', async () =>
		withFixture(async (a) => {
			const extra =
				"CREATE TABLE baseline_blob(id INTEGER PRIMARY KEY,payload BLOB); INSERT INTO baseline_blob VALUES(1,X'00FF7A');";
			a.db.exec(extra);
			const sql = drillFixtureSql() + '\n' + extra;
			const reference = await drillFixtureBaselineOptions(sql, undefined, 'DB_SAMARINDA_GROUP', a);
			const reordered = changedBaseline(reference, (baseline) => {
				baseline.tables = Object.fromEntries(Object.entries(baseline.tables).reverse());
			});
			const fixture = await temporaryDump(sql, reordered);
			try {
				const report = await main(['--file', fixture.file, ...fixture.args, '--d1']);
				assert.equal(report.baselineVerified, true);
				assert.ok(report.tables.includes('baseline_blob'));
				assert.ok(report.checks.some((check) => check.name === 'baseline'));
			} finally {
				fixture.close();
			}
		}));

	await test('actual workerd checker rejects post-copy financial/completeness/hash corruption and disposes owned proxy', async () => {
		for (const [corruption, message] of [
			[
				"UPDATE transaksi_kasir SET jumlah=3,nominal=30000 WHERE id='tk2'",
				/relationships.*tidak cocok/
			],
			["DELETE FROM transaksi_kasir WHERE id='tk1'", /baseline.*counts\/field hashes/],
			[
				"UPDATE buku_kas SET deskripsi='changed field, unchanged counts' WHERE id='bk1'",
				/baseline.*counts\/field hashes/
			]
		]) {
			const fixture = await temporaryDump();
			let disposed = false,
				corrupted = false;
			try {
				await assert.rejects(
					main(['--file', fixture.file, ...fixture.args, '--d1'], {
						getPlatformProxy: async (options) => {
							const { getPlatformProxy } = await import('wrangler');
							const proxy = await getPlatformProxy(options);
							const db = proxy.env.DB_SAMARINDA_GROUP;
							return {
								env: {
									DB_SAMARINDA_GROUP: {
										batch: (statements) => db.batch(statements),
										prepare: (sql) => {
											const statement = db.prepare(sql);
											if (
												sql.startsWith("SELECT name FROM sqlite_master WHERE type='table'") &&
												!corrupted
											) {
												return {
													all: async () => {
														await db.prepare(corruption).run();
														corrupted = true;
														return statement.all();
													}
												};
											}
											return statement;
										}
									}
								},
								dispose: async () => {
									disposed = true;
									await proxy.dispose();
								}
							};
						}
					}),
					message
				);
				assert.equal(
					corrupted,
					true,
					'Must commit the corrupt row in actual disposable workerd, not mock a response'
				);
				assert.equal(disposed, true);
			} finally {
				fixture.close();
			}
		}
	});

	await test('failure saat copy maupun startup tetap menutup resources milik run', async () => {
		for (const stage of ['startup', 'copy']) {
			const fixture = await temporaryDump();
			const database = new DatabaseSync(':memory:');
			let disposed = false;
			try {
				await assert.rejects(
					main(['--file', fixture.file, ...fixture.args, '--d1'], {
						createDatabase: () => database,
						getPlatformProxy: async () => {
							if (stage === 'startup') throw new Error('fixture-startup-failure');
							return {
								env: {
									DB_SAMARINDA_GROUP: {
										prepare: () => {
											throw new Error('fixture-copy-failure');
										}
									}
								},
								dispose: async () => {
									disposed = true;
								}
							};
						}
					}),
					/fixture-(startup|copy)-failure/
				);
				assert.equal(disposed, stage === 'copy');
				assert.throws(() => database.prepare('SELECT 1'), /not open|closed/i);
			} finally {
				fixture.close();
			}
		}
	});

	await test('CLI flag remote ditolak sebelum membuat adapter', async () => {
		await assert.rejects(main(['--remote']), /Argumen tidak diizinkan/);
	});
	await test('workerd D1 menegakkan FK yang dideklarasikan', async () => {
		const { getPlatformProxy } = await import('wrangler');
		const proxy = await getPlatformProxy({ configPath: 'wrangler.pages.jsonc', persist: false });
		try {
			const db = proxy.env.DB_SAMARINDA_GROUP;
			assert.equal((await db.prepare('PRAGMA foreign_keys').first()).foreign_keys, 1);
			await db.batch([
				db.prepare('CREATE TABLE drill_parent(id TEXT PRIMARY KEY)'),
				db.prepare(
					'CREATE TABLE drill_child(id TEXT PRIMARY KEY,parent_id TEXT REFERENCES drill_parent(id))'
				)
			]);
			await assert.rejects(
				db.prepare("INSERT INTO drill_child VALUES('child','missing')").run(),
				/FOREIGN KEY constraint failed/i
			);
		} finally {
			await proxy.dispose();
		}
	});

	test('canonicalSql: backtick/bracket identifiers equal bare ones; literals and DQS stay exact', () => {
		// Production DDL differs from drizzle only in backtick quoting/type casing.
		assert.equal(
			canonicalSql('CREATE INDEX idx_a ON auth_sessions("cabang_id",user_id)'),
			canonicalSql('CREATE INDEX `idx_a` ON `auth_sessions`("cabang_id",`user_id`)')
		);
		assert.equal(
			canonicalSql('CREATE TABLE t(idempotency_key TEXT, [b] int)'),
			canonicalSql('CREATE TABLE `t`(`idempotency_key` text, b INT)')
		);
		assert.notEqual(
			canonicalSql("CREATE TABLE t(a text DEFAULT 'X')"),
			canonicalSql("CREATE TABLE t(a text DEFAULT 'x')")
		);
		assert.notEqual(
			canonicalSql('CREATE INDEX i ON t(a,b)'),
			canonicalSql('CREATE INDEX i ON t(a,c)')
		);
		// Double quotes may be a string literal (DQS): never equal to a keyword or bare identifier.
		assert.notEqual(
			canonicalSql('CREATE TABLE t(a text DEFAULT CURRENT_TIMESTAMP)'),
			canonicalSql('CREATE TABLE t(a text DEFAULT "CURRENT_TIMESTAMP")')
		);
		assert.notEqual(
			canonicalSql('CREATE TABLE t(a text DEFAULT "Active")'),
			canonicalSql('CREATE TABLE t(a text DEFAULT "active")')
		);
	});
}
