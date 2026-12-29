import assert from 'node:assert/strict';
import { readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
	assertBackupCoversBranch,
	countSql,
	deleteSql,
	parseArgs,
	WIPE_TABLES,
	wipeBranchHistory
} from './wipe-branch-history.mjs';
import { loadDrillContract } from './restore-drill-local.mjs';
import { argsFor, backupFixture, fakeExecutor } from './wipe-branch-history-test-fixtures.mjs';
import { registerWipeRuntimeTests } from './wipe-branch-history-runtime-tests.mjs';

await test('parseArgs rejects invalid/ambiguous branch, source, confirmation and modes', () => {
	assert.throws(() => parseArgs(['--ngawur']), /tidak diizinkan/);
	assert.throws(() => parseArgs([]), /--branch wajib/);
	for (const branch of ['jakarta', '__proto__', 'toString'])
		assert.throws(() => parseArgs(['--branch', branch]), /--branch wajib/);
	assert.throws(() => parseArgs(['--branch', 'samarinda']), /backup-manifest wajib/);
	const base = ['--branch', 'samarinda', '--backup-manifest', 'm'];
	assert.throws(() => parseArgs([...base, '--apply']), /confirm/);
	assert.throws(() => parseArgs([...base, '--apply', '--confirm', 'balikpapan']), /confirm/);
	assert.throws(
		() => parseArgs([...base, '--dry-run', '--apply', '--confirm', 'samarinda']),
		/bertentangan/
	);
	assert.throws(() => parseArgs([...base, '--branch', 'berau']), /duplikat/);
	assert.throws(() => parseArgs([...base, '--live', '--persist-to', 'owned']), /bertentangan/);
	assert.equal(parseArgs([...base, '--apply', '--confirm', 'samarinda']).apply, true);
	assert.equal(parseArgs(base).live, false);
});
await test('delete children precedes parents', () => {
	for (const [a, b] of [
		['transaksi_kasir', 'buku_kas'],
		['produk_mutasi', 'buku_kas'],
		['bahan_mutasi', 'buku_kas']
	])
		assert.ok(WIPE_TABLES.indexOf(a) < WIPE_TABLES.indexOf(b));
});
await test('no wiped table is protected by a DELETE trigger in the migrations', () => {
	// Live wipe 14 Okt 2026 failed atomically on STOCK_RECONCILIATION_ITEMS_IMMUTABLE (0032).
	// BEFORE dan AFTER DELETE sama-sama bisa RAISE(ABORT); nama tabel boleh berprefiks main.
	const guarded = loadDrillContract()
		.objects.filter((object) => object.key.startsWith('trigger:'))
		.map((object) =>
			/(?:before|after) delete on [`"]?(?:main\.)?[`"]?(\w+)/i.exec(object.sql)?.[1]?.toLowerCase()
		)
		.filter(Boolean);
	assert.ok(guarded.includes('stock_reconciliation_items'), 'contract exposes delete guards');
	for (const table of WIPE_TABLES) assert.ok(!guarded.includes(table), table);
});
await test('full verified backup needs COMPLETE and exact branch identity', async () => {
	const f = await backupFixture();
	try {
		assert.equal(
			(await assertBackupCoversBranch(f.path, 'samarinda', f)).binding,
			'DB_SAMARINDA_GROUP'
		);
		await assert.rejects(assertBackupCoversBranch(f.path, 'jakarta', f), /branch wajib/);
		unlinkSync(join(f.dir, 'COMPLETE'));
		await assert.rejects(assertBackupCoversBranch(f.path, 'samarinda', f), /COMPLETE/);
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});
await test('fabricated/partial/missing/tampered backup rejects before any target access', async () => {
	const f = await backupFixture();
	let calls = 0;
	try {
		const source = readFileSync(f.path, 'utf8');
		writeFileSync(f.path, JSON.stringify({ schema: 'zatiaraspos-d1-backup-v1', shards: [] }));
		await assert.rejects(
			wipeBranchHistory(argsFor(f, true), () => {
				calls++;
			}),
			/tepat tiga shard/
		);
		writeFileSync(f.path, 'not-json');
		await assert.rejects(
			wipeBranchHistory(argsFor(f, true), () => {
				calls++;
			})
		);
		writeFileSync(f.path, source);
		writeFileSync(join(f.dir, 'db_0.sql'), 'CREATE TABLE tampered(x);');
		await assert.rejects(
			wipeBranchHistory(argsFor(f, true), () => {
				calls++;
			}),
			/Hash\/readback/
		);
		await assert.rejects(
			assertBackupCoversBranch(join(f.dir, 'missing.json'), 'samarinda', f),
			/ENOENT/
		);
		assert.equal(calls, 0);
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});
await test('healthy checksum/COMPLETE toy SQL cannot authorize actual wipe before any target call', async () => {
	const f = await backupFixture(true);
	let calls = 0;
	try {
		await assert.rejects(
			wipeBranchHistory(
				argsFor(f, true),
				() => {
					calls++;
					return { n: 0 };
				},
				() => {
					calls++;
				}
			),
			/schema|drill/i
		);
		assert.equal(calls, 0);
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});
await test('actual API apply without confirmation cannot bypass CLI safety', async () => {
	const f = await backupFixture();
	let calls = 0;
	try {
		const args = argsFor(f, true);
		delete args.confirm;
		await assert.rejects(
			wipeBranchHistory(
				args,
				() => {
					calls++;
					return { n: 0 };
				},
				() => {
					calls++;
				}
			),
			/confirm/
		);
		assert.equal(calls, 0);
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});
await test('baseline pin/identity and missing legacy inventory must veto destructive source', async () => {
	const f = await backupFixture();
	let calls = 0;
	try {
		await assert.rejects(
			wipeBranchHistory({ ...argsFor(f, true), baselineFile: null }, () => {
				calls++;
			}),
			/baseline.*wajib/
		);
		await assert.rejects(
			wipeBranchHistory({ ...argsFor(f, true), baselineSha256: '0'.repeat(64) }, () => {
				calls++;
			}),
			/SHA-256 baseline/
		);
		await assert.rejects(assertBackupCoversBranch(f.path, 'berau', f), /identity/);
		assert.equal(calls, 0);
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});
await test('async read/dry-run are awaited, malformed counts fail closed, no apply calls', async () => {
	const f = await backupFixture();
	try {
		const seen = [];
		const result = await wipeBranchHistory(
			argsFor(f),
			async (...args) => fakeExecutor(f.counts, seen)(...args),
			() => assert.fail('must not apply')
		);
		assert.equal(result.report.find((r) => r.table === 'buku_kas').before, 2);
		assert.ok(seen.every((sql) => sql.startsWith('SELECT')));
		await assert.rejects(
			wipeBranchHistory(
				argsFor(f, true),
				async () => undefined,
				() => assert.fail('must not apply')
			),
			/count tidak valid/
		);
		await assert.rejects(
			wipeBranchHistory(argsFor(f, true), fakeExecutor({ ...f.counts, buku_kas: 3 }), () =>
				assert.fail('must not apply')
			),
			/Target berbeda/
		);
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});
await test('restore row guard preserves ownership before and after 0051', () => {
	const db = new DatabaseSync(':memory:');
	try {
		db.exec(
			readFileSync(new URL('../drizzle/0042_archive_restore_staging.sql', import.meta.url), 'utf8')
		);
		const digest = '0'.repeat(64);
		db.prepare(
			`INSERT INTO archive_restore_jobs VALUES('job','berau','arc',?,1,0,'staging','2026-01-01',NULL)`
		).run(digest);
		db.prepare(`INSERT INTO archive_restore_rows VALUES('job','berau','buku_kas','row',?)`).run(
			JSON.stringify({ id: 'row', cabang_id: 'berau' })
		);
		const count = (branch) => {
			const { sql, params } = countSql('archive_restore_rows', branch);
			return db.prepare(sql).get(...params).n;
		};
		assert.equal(count('berau'), 1);
		assert.equal(count('samarinda'), 0);
		db.exec(
			readFileSync(
				new URL('../drizzle/0051_archive_restore_row_branch.sql', import.meta.url),
				'utf8'
			)
		);
		assert.equal(count('berau'), 1);
		assert.equal(count('samarinda'), 0);
		assert.throws(() => deleteSql('archive_restore_rows', 'berau'), /tidak boleh dihapus/);
	} finally {
		db.close();
	}
});
await test('archive/restore intent blocks BEFORE apply', async () => {
	const f = await backupFixture();
	try {
		for (const table of ['archive_jobs', 'archive_job_items', 'archive_restore_jobs'])
			await assert.rejects(
				wipeBranchHistory(argsFor(f, true), fakeExecutor({ ...f.counts, [table]: 1 }), () =>
					assert.fail('must not apply')
				),
				/arsip harus ditangani/
			);
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});
await test('apply one awaited file, all deletes scoped, late failure never claims success', async () => {
	const f = await backupFixture();
	try {
		const applied = [];
		const target = { ...f.counts };
		const result = await wipeBranchHistory(
			argsFor(f, true),
			fakeExecutor(target),
			async (binding, sql) => {
				applied.push({ binding, sql });
				for (const table of WIPE_TABLES) target[table] = 0;
			}
		);
		assert.equal(applied.length, 1);
		assert.equal(applied[0].binding, 'DB_SAMARINDA_GROUP');
		// D1 remote rejects explicit transactions in --file (live 14 Okt 2026).
		assert.doesNotMatch(applied[0].sql, /\bBEGIN\b|\bCOMMIT\b|\bSAVEPOINT\b/i);
		assert.deepEqual(
			[...applied[0].sql.matchAll(/DELETE FROM (\w+) WHERE cabang_id = 'samarinda';/g)].map(
				(m) => m[1]
			),
			[...WIPE_TABLES]
		);
		assert.ok(!/DELETE FROM \w+;/.test(applied[0].sql));
		for (const table of WIPE_TABLES) assert.ok(applied[0].sql.includes(`WIPE_REMAIN:${table}`));
		assert.ok(result.report.every((r) => r.after === 0));
		// A file that "succeeds" but leaves rows (non-atomic remote execution) is read back and refused.
		await assert.rejects(
			wipeBranchHistory(argsFor(f, true), fakeExecutor({ ...f.counts }), async () => {}),
			/Wipe tak konsisten/
		);
		await assert.rejects(
			wipeBranchHistory(argsFor(f, true), fakeExecutor(f.counts), async () => {
				throw new Error('injected apply failure');
			}),
			/injected/
		);
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

await registerWipeRuntimeTests();
