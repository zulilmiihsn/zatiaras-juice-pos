import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import {
	assertDrillParity,
	captureDrillParity,
	checkDrillDatabase as checkDatabase,
	main
} from './restore-drill-local.mjs';
import { drillFixtureSql } from './test-fixtures/drill-dump.mjs';
import { orderedDrillSql } from './ordered-drill-sql.mjs';
import {
	changedBaseline,
	checkDrillDatabase,
	injectLegacyCorruption,
	memAdapter,
	temporaryDump,
	withFixture
} from './restore-drill-local-test-helpers.mjs';
import { registerRestoreDrillD1Tests } from './restore-drill-local-d1-tests.mjs';

await test('ordered staging restore preserves all rows with foreign keys and active kiosk fences', async () => {
	for (const branch of ['samarinda', 'balikpapan', 'berau']) {
		const source = memAdapter();
		const target = memAdapter();
		try {
			source.db.exec(drillFixtureSql(undefined, branch));
			source.db.exec(
				`UPDATE sesi_toko SET is_active=0; INSERT INTO produk(id,cabang_id,nama,harga) VALUES('p','${branch}','uji',10000); INSERT INTO kiosk_shift_cutover VALUES('${branch}')`
			);
			target.db.exec(`PRAGMA foreign_keys=ON; BEGIN; ${orderedDrillSql(source.db)} COMMIT;`);
			assertDrillParity(await captureDrillParity(source), await captureDrillParity(target));
			assert.throws(
				() =>
					target.db.exec(
						`INSERT INTO produk(id,cabang_id,nama,harga) VALUES('q','${branch}','uji',10000)`
					),
				/KIOS_INVENTORY_FENCED/
			);
		} finally {
			source.close();
			target.close();
		}
	}
});

await test('backup lengkap PASS dengan seluruh cek', async () =>
	withFixture(async (a) => {
		const report = await checkDrillDatabase(a);
		assert.ok(report.tables.includes('buku_kas'));
		for (const name of [
			'schema',
			'migrasi',
			'integrity_check',
			'quick_check',
			'counter',
			'receipt'
		])
			assert.ok(report.checks.some((c) => c.name === name));
		assert.ok(report.tables.length > 20);
	}));
await test('baseline required: healthy full schema alone cannot certify completeness', async () =>
	withFixture(async (a) => {
		await assert.rejects(checkDatabase(a), /baseline.*wajib/);
	}));
await test('expected baseline catches missing legacy detail even when domain checks stay valid', async () =>
	withFixture(async (a) => {
		a.db.exec("DELETE FROM transaksi_kasir WHERE id='tk1'");
		await assert.rejects(checkDrillDatabase(a), /baseline.*counts\/field hashes/);
	}));
await test('actual SQLite CLI rejects absent approved baseline, not PASS a schema-only certification', async () => {
	const fixture = await temporaryDump();
	try {
		const result = spawnSync(
			process.execPath,
			['scripts/restore-drill-local.mjs', '--file', fixture.file],
			{ encoding: 'utf8', timeout: 30000 }
		);
		assert.equal(result.status, 1, result.stdout + result.stderr);
		assert.match(result.stderr, /baseline.*wajib/);
		assert.doesNotMatch(result.stdout, /PASS restore/);
	} finally {
		fixture.close();
	}
});

await test('API cannot self-certify a fabricated database ID by copying it into expected identity', async () =>
	withFixture(async (a) => {
		const options = changedBaseline(a.baselineOptions, (baseline) => {
			baseline.database.id = '00000000-0000-4000-8000-000000000000';
		});
		options.databaseIdentity = {
			...options.databaseIdentity,
			id: '00000000-0000-4000-8000-000000000000'
		};
		await assert.rejects(checkDatabase(a, 'full', options), /baseline.*identity/);
	}));
await test('approved inventory validates every count/hash and binds schema/source/identity', async () =>
	withFixture(async (a) => {
		for (const [mutate, message] of [
			[
				(b) => {
					b.tables.transaksi_kasir.count--;
				},
				/counts\/field hashes/
			],
			[
				(b) => {
					b.tables.buku_kas.sha256 = '0'.repeat(64);
				},
				/counts\/field hashes/
			],
			[
				(b) => {
					b.tables.buku_kas.count = true;
				},
				/count\/hash inventory/
			],
			[
				(b) => {
					delete b.tables.buku_kas;
				},
				/inventory tabel wajib/
			],
			[
				(b) => {
					b.tables.ghost = { count: 0, sha256: '0'.repeat(64) };
				},
				/counts\/field hashes/
			],
			[
				(b) => {
					b.database.name = 'wrong-name';
				},
				/identity/
			],
			[
				(b) => {
					b.database.binding = 'DB_BERAU_GROUP';
				},
				/identity/
			],
			[
				(b) => {
					b.migration = '0040_profil_unique_username.sql';
				},
				/migration/
			],
			[
				(b) => {
					b.source.bytes++;
				},
				/bytes\/SHA/
			],
			[
				(b) => {
					b.source.sha256 = '0'.repeat(64);
				},
				/bytes\/SHA/
			]
		])
			await assert.rejects(
				checkDatabase(a, 'full', changedBaseline(a.baselineOptions, mutate)),
				message
			);
		await assert.rejects(
			checkDatabase(a, 'full', {
				...a.baselineOptions,
				baseline: { ...a.baselineOptions.baseline, text: a.baselineOptions.baseline.text + ' ' }
			}),
			/SHA-256 baseline/
		);
		assert.equal((await checkDrillDatabase(a)).baselineVerified, true);
	}));

await test('dump mainan satu tabel GAGAL', async () => {
	const a = memAdapter();
	try {
		a.db.exec(`CREATE TABLE buku_kas(id TEXT);`);
		await assert.rejects(checkDrillDatabase(a), /tabel aplikasi hilang/);
	} finally {
		a.close();
	}
});
await test('dua tabel POS lengkap tetap dump parsial dan harus ditolak', async () => {
	const a = memAdapter();
	try {
		a.db.exec(
			`CREATE TABLE buku_kas(id TEXT PRIMARY KEY, cabang_id TEXT, waktu TEXT, sumber TEXT, tipe TEXT, jenis TEXT, nominal REAL, metode_bayar TEXT, receipt_snapshot TEXT, nomor_harian INTEGER, tanggal_nomor TEXT); CREATE TABLE transaksi_kasir(id TEXT PRIMARY KEY, cabang_id TEXT, buku_kas_id TEXT, jumlah INTEGER, nominal REAL);`
		);
		await assert.rejects(checkDrillDatabase(a), /schema/);
	} finally {
		a.close();
	}
});
await test('kolom POS hilang GAGAL', async () =>
	withFixture(async (a) => {
		a.db.exec(
			`CREATE TABLE bk_new AS SELECT id,cabang_id FROM buku_kas; DROP TABLE buku_kas; ALTER TABLE bk_new RENAME TO buku_kas;`
		);
		await assert.rejects(checkDrillDatabase(a), /kolom hilang/);
	}));
// Backup shard yang belum menerima 0045 tidak punya FK: hanya pemeriksaan domain yang menangkap yatim.
const BEFORE_FK_MIGRATION = '0044_pos_orders_start_processing.sql';
const ORPHAN_DETAIL = `INSERT INTO transaksi_kasir(id,cabang_id,buku_kas_id,jumlah,nominal) VALUES('tk-yatim','samarinda','tidak-ada',1,5000);`;
const CROSS_BRANCH_DETAIL = `INSERT INTO transaksi_kasir(id,cabang_id,buku_kas_id,jumlah,nominal) VALUES('tk-cross','berau','bk1',1,5000);`;
await test('detail yatim GAGAL pada backup skema sebelum FK', async () =>
	withFixture(async (a) => {
		a.db.exec(ORPHAN_DETAIL);
		await assert.rejects(
			checkDrillDatabase(a, 'full', { expectedMigration: BEFORE_FK_MIGRATION }),
			/yatim/
		);
	}, BEFORE_FK_MIGRATION));
await test('parent cabang lain tidak menyembunyikan detail yatim pada skema sebelum FK', async () =>
	withFixture(async (a) => {
		a.db.exec(CROSS_BRANCH_DETAIL);
		await assert.rejects(
			checkDrillDatabase(a, 'full', { expectedMigration: BEFORE_FK_MIGRATION }),
			/yatim/
		);
	}, BEFORE_FK_MIGRATION));
await test('detail yatim GAGAL oleh pemeriksaan FK pada skema ber-FK', async () =>
	withFixture(async (a) => {
		a.db.exec(ORPHAN_DETAIL);
		await assert.rejects(checkDrillDatabase(a), /FK deklaratif/);
	}));
await test('detail lintas cabang GAGAL oleh pemeriksaan FK pada skema ber-FK', async () =>
	withFixture(async (a) => {
		a.db.exec(CROSS_BRANCH_DETAIL);
		await assert.rejects(checkDrillDatabase(a), /FK deklaratif/);
	}));
await test('stok negatif GAGAL', async () =>
	withFixture(async (a) => {
		assert.throws(
			() => a.db.exec(`UPDATE bahan SET stok_saat_ini=-1 WHERE id='b1';`),
			/INSUFFICIENT_INGREDIENT/
		);
		injectLegacyCorruption(a, `UPDATE bahan SET stok_saat_ini=-1 WHERE id='b1';`);
		await assert.rejects(checkDrillDatabase(a), /negatif/);
	}));
await test('pasangan nomor tak lengkap GAGAL', async () =>
	withFixture(async (a) => {
		const sql = `INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal,metode_bayar,nomor_harian,stock_policy_mode,stock_policy_revision) VALUES('bk3','samarinda','2025-01-03T00:00:00Z','pos','in','pendapatan_usaha',5000,'tunai',9,'tracked',0);`;
		assert.throws(() => a.db.exec(sql), /INVALID_NOMOR_HARIAN/);
		injectLegacyCorruption(a, sql);
		await assert.rejects(checkDrillDatabase(a), /pasangan nomor|nomor-pair/);
	}));
await test('counter tertinggal GAGAL', async () =>
	withFixture(async (a) => {
		a.db.exec('UPDATE pos_nomor_harian SET terakhir=1;');
		await assert.rejects(checkDrillDatabase(a), /counter hilang\/tertinggal/);
	}));
await test('counter hilang GAGAL', async () =>
	withFixture(async (a) => {
		a.db.exec('DELETE FROM pos_nomor_harian;');
		await assert.rejects(checkDrillDatabase(a), /counter hilang\/tertinggal/);
	}));
await test('schema tanpa index unik dan ledger migrasi tidak dapat PASS', async () => {
	await withFixture(async (a) => {
		const { name } = a.get(
			`SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL LIMIT 1`
		);
		a.db.exec(`DROP INDEX "${name}";`);
		await assert.rejects(checkDrillDatabase(a), /definisi\/constraint/);
	});
	await withFixture(async (a) => {
		a.db.exec('DELETE FROM d1_migrations WHERE id=(SELECT MAX(id) FROM d1_migrations);');
		await assert.rejects(checkDrillDatabase(a), /ledger tidak cocok/);
	});
});
await test('receipt JSON null atau total berbeda GAGAL, NULL SQL legacy tetap sah', async () => {
	for (const value of ['null', '{}'])
		await withFixture(async (a) => {
			a.db.prepare(`UPDATE buku_kas SET receipt_snapshot=? WHERE id='bk2'`).run(value);
			await assert.rejects(checkDrillDatabase(a), /Snapshot struk/);
		});
	await withFixture(async (a) => {
		a.db.exec(`UPDATE buku_kas SET nominal=21000 WHERE id='bk2';`);
		await assert.rejects(checkDrillDatabase(a), /Snapshot struk.*totals/);
	});
});
await test('SQL dump juga tunduk preflight bisnis canonical, bukan hanya schema/parity', async () => {
	for (const [field, value] of [
		['created_at', 'not-a-date'],
		['jumlah', 'not-a-quantity']
	])
		await withFixture(async (a) => {
			a.db.prepare(`UPDATE buku_kas SET ${field}=? WHERE id='bk2'`).run(value);
			await assert.rejects(checkDrillDatabase(a), /business.*tidak valid/);
		});
});

await test('SQL financial relationships menolak baris valid sendiri tetapi set POS tidak konsisten', async () => {
	for (const sql of [
		`DELETE FROM transaksi_kasir WHERE id='tk2';`,
		`UPDATE transaksi_kasir SET jumlah=3,nominal=30000 WHERE id='tk2';`,
		`UPDATE transaksi_kasir SET jumlah=1,harga=20000,harga_dasar=20000 WHERE id='tk2';`,
		`UPDATE transaksi_kasir SET nama_produk='Bukan fixture' WHERE id='tk2';`
	])
		await withFixture(async (a) => {
			a.db.exec(sql);
			await assert.rejects(checkDrillDatabase(a), /relationships.*tidak cocok/);
		});
});
await test('CLI rejects corrupt financial source before starting even disposable D1', async () => {
	const fixture = await temporaryDump(
		drillFixtureSql() + `\nUPDATE transaksi_kasir SET jumlah=3,nominal=30000 WHERE id='tk2';`
	);
	let started = false;
	try {
		await assert.rejects(
			main(['--file', fixture.file, ...fixture.args, '--d1'], {
				getPlatformProxy: async () => {
					started = true;
					throw new Error('must-not-start');
				}
			}),
			/relationships/
		);
		assert.equal(started, false);
	} finally {
		fixture.close();
	}
});

await test('CLI baseline/source trust anchors reject before creating any database or proxy', async () => {
	const fixture = await temporaryDump();
	try {
		writeFileSync(fixture.file, drillFixtureSql() + '\n-- changed source bytes');
		let created = false;
		await assert.rejects(
			main(['--file', fixture.file, ...fixture.args, '--d1'], {
				createDatabase: () => {
					created = true;
					throw new Error('must-not-create');
				}
			}),
			/baseline.*bytes\/SHA/
		);
		assert.equal(created, false);
		writeFileSync(fixture.file, drillFixtureSql());
		writeFileSync(fixture.baselineFile, fixture.options.baseline.text + ' ');
		await assert.rejects(
			main(['--file', fixture.file, ...fixture.args], {
				createDatabase: () => {
					created = true;
					throw new Error('must-not-create');
				}
			}),
			/SHA-256 baseline/
		);
		assert.equal(created, false);
	} finally {
		fixture.close();
	}
});
await test('actual CLI rejects missing legacy row even with newly approved source byte digest', async () => {
	const sql = drillFixtureSql() + "\nDELETE FROM transaksi_kasir WHERE id='tk1';";
	const fixture = await temporaryDump(sql); // inventory remains from the independent complete fixture
	try {
		const result = spawnSync(
			process.execPath,
			['scripts/restore-drill-local.mjs', '--file', fixture.file, ...fixture.args],
			{ encoding: 'utf8', timeout: 30000 }
		);
		assert.equal(result.status, 1, result.stdout + result.stderr);
		assert.match(result.stderr, /baseline.*counts\/field hashes/);
		assert.doesNotMatch(result.stdout, /PASS restore/);
	} finally {
		fixture.close();
	}
});

await registerRestoreDrillD1Tests();
