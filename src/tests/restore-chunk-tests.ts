import assert from 'node:assert/strict';
import {
	BK_FIELDS,
	buildRestoreChunks,
	DEFAULT_RESTORE_CHUNK_ROWS,
	diffAgainstExisting,
	MAX_RESTORE_SQL_BYTES
} from '../../scripts/restore-archive-lib.mjs';
import { createTestD1 } from './helpers/testD1';
import { applyRestorePlan, applyRestoreStages } from './helpers/restorePlan';
import {
	actualCliRegression,
	archiveOf,
	createRestoreChunkHarness,
	FIXED_RESTORE_NOW,
	LIVE_RESTORE_TABLES,
	representativeBudgetRegression,
	verifyStagedRestoreUpgrade
} from './helpers/restoreChunkChecks';
import { buildLaporanAggregate } from '../lib/server/reportQueries';

const { db, close } = await createTestD1();
const fixedNow = FIXED_RESTORE_NOW;
const liveTables = LIVE_RESTORE_TABLES;
const harness = createRestoreChunkHarness(db);
const { applyStatements, reset, snapshot, count } = harness;

try {
	await verifyStagedRestoreUpgrade(db, harness);
	actualCliRegression();
	const small = archiveOf(3, 5000);
	const single = buildRestoreChunks(small, { now: fixedNow }, 100);
	assert.equal(single.chunks.length, 1);
	assert.equal(single.totalRows, 3);
	await applyStatements(single.chunks[0].statements);
	assert.equal(await count(), 0, 'Staging never commits a live row');
	await applyStatements(single.final.statements);
	// Oracle = arsip masukan itu sendiri, dibandingkan per field bisnis kanonik.
	const restored = (await snapshot()).buku_kas as Array<Record<string, unknown>>;
	const fidelity = diffAgainstExisting(
		small.buku_kas,
		new Map(restored.map((row) => [String(row.id), row])),
		BK_FIELDS
	);
	assert.equal(restored.length, small.buku_kas.length);
	// Pembanding mentah, independen dari fieldValue yang dipakai staging.
	for (const input of small.buku_kas as Array<Record<string, unknown>>) {
		const row = restored.find((candidate) => candidate.id === input.id);
		assert.ok(row, `Baris arsip hilang: ${String(input.id)}`);
		assert.equal(row.restored_from_archive, 1, 'Penanda restore wajib tertulis');
		for (const [column, value] of Object.entries(input)) {
			assert.equal(row[column], value, `Kolom ${column} berubah saat restore`);
		}
	}
	assert.deepEqual(
		{ insert: fidelity.insert.length, conflict: fidelity.conflict },
		{ insert: 0, conflict: [] },
		'Staged final preserves every archived business field'
	);

	const big = archiveOf(250, 1000);
	const planned = buildRestoreChunks(big, { now: fixedNow }, 100);
	assert.deepEqual(
		planned.chunks.map((c) => c.rows),
		[100, 100, 50]
	);
	assert.ok(
		planned.final.statements.length <= 20,
		'Final statement count is independent of archive rows'
	);
	for (const stage of planned.chunks) {
		assert.ok(
			stage.statements.every(
				(sql) =>
					!/^(INSERT INTO buku_kas|INSERT INTO transaksi_kasir|DELETE FROM ringkasan|INSERT INTO pengaturan|UPDATE archive_jobs)/.test(
						sql
					)
			)
		);
		assert.ok(stage.statements.every((sql) => Buffer.byteLength(sql) <= MAX_RESTORE_SQL_BYTES));
	}
	assert.ok(
		planned.final.statements.every((sql) => Buffer.byteLength(sql) <= MAX_RESTORE_SQL_BYTES)
	);
	assert.throws(
		() => buildRestoreChunks({ ...big, buku_kas: [{ id: 'bad' }] }),
		/tidak valid|Counts/
	);
	assert.throws(
		() =>
			buildRestoreChunks({
				...small,
				buku_kas: [{ ...small.buku_kas[0], deskripsi: 'x'.repeat(100000) }],
				meta: { ...small.meta, counts: { buku_kas: 1, transaksi_kasir: 0 } }
			}),
		/RESTORE_BUDGET_BLOCKED/
	);

	await reset();
	const original = await snapshot();
	await applyStatements(planned.chunks[0].statements);
	assert.deepEqual(
		await snapshot(),
		original,
		'Crash after stage 0 leaves the entire live state intact'
	);
	await assert.rejects(applyStatements(planned.final.statements), /malformed JSON|D1_ERROR/);
	assert.deepEqual(await snapshot(), original, 'Incomplete staging cannot finalize');
	for (const stage of planned.chunks) {
		await applyStatements(stage.statements);
		assert.deepEqual(await snapshot(), original);
	}
	assert.equal(await count('archive_restore_rows'), 250);
	await applyStatements(planned.final.statements);
	assert.equal(await count(), 250);
	assert.equal(
		await count('archive_restore_rows'),
		0,
		'Final cleanup belongs to the atomic commit'
	);
	assert.equal(
		(await buildLaporanAggregate(db, 'samarinda', '2025-11-01', '2025-11-01')).summary.pendapatan,
		250000
	);
	const committed = await snapshot();
	await applyRestorePlan(db, planned);
	assert.deepEqual(
		await snapshot(),
		committed,
		'Lost final response/retry neither duplicates nor rewrites commit'
	);
	const changedSource = buildRestoreChunks(archiveOf(250, 1001), { now: fixedNow });
	await assert.rejects(
		applyStatements(changedSource.chunks[0].statements),
		/malformed JSON|D1_ERROR/
	);
	assert.deepEqual(await snapshot(), committed);

	// A target row changes AFTER all stages. Final must roll back every earlier proposed live mutation.
	await reset();
	await applyRestoreStages(db, planned);
	await db
		.prepare(
			"INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal,metode_bayar) VALUES('chunk-bk-249','samarinda','2025-11-01T01:00:00Z','catat','in','pendapatan_usaha',9999,'tunai')"
		)
		.run();
	const conflictBefore = await snapshot();
	await assert.rejects(applyStatements(planned.final.statements), /malformed JSON|D1_ERROR/);
	assert.deepEqual(await snapshot(), conflictBefore);

	// Deliberately fail AFTER inserts, marker, checkpoint and cleanup. The batch must undo all of them.
	await reset();
	await applyRestoreStages(db, planned);
	const lateBefore = await snapshot([
		...liveTables,
		'archive_restore_jobs',
		'archive_restore_rows'
	]);
	await assert.rejects(
		applyStatements([
			...planned.final.statements,
			"SELECT json('injected-final-statement-failure');"
		]),
		/malformed JSON|D1_ERROR/
	);
	assert.deepEqual(
		await snapshot([...liveTables, 'archive_restore_jobs', 'archive_restore_rows']),
		lateBefore
	);
	await Promise.all([
		applyStatements(planned.final.statements),
		applyStatements(planned.final.statements)
	]);
	assert.equal(await count(), 250);
	assert.equal(await count('archive_restore_jobs'), 1);
	assert.equal(
		(await buildLaporanAggregate(db, 'samarinda', '2025-11-01', '2025-11-01')).summary.pendapatan,
		250000
	);
	assert.equal(DEFAULT_RESTORE_CHUNK_ROWS, 100);
	await representativeBudgetRegression(db, harness, 11000);
	await representativeBudgetRegression(db, harness, 22000);
	console.log(
		'restore-chunk-tests: staging/upgrade/atomic-final/legacy-parity/zero-live-crash/late-conflict/late-rollback/retry/concurrency/budget passed',
		process.argv.includes('--d1') ? '(workerd D1)' : '(SQLite)'
	);
} finally {
	await close();
}
