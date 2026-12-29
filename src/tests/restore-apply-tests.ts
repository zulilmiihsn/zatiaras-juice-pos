import assert from 'node:assert/strict';
import {
	buildRestoreChunks,
	diffAgainstExisting,
	BK_FIELDS,
	TK_FIELDS
} from '../../scripts/restore-archive-lib.mjs';
import { createTestD1 } from './helpers/testD1';
import { applyRestorePlan } from './helpers/restorePlan';
import {
	BASE_RESTORE_ARCHIVE as archive,
	createRestoreApplyHarness,
	RESTORE_HEADER as header
} from './helpers/restoreApplyHarness';
import {
	assertMalformedWholeArchivePreflight,
	cliPreflightRegressions,
	preflightInvariantRegressions
} from './helpers/restoreApplyPreflightChecks';
import {
	numberedRestoreRegressions,
	stagedPosParityRegressions
} from './helpers/restoreApplyNumberedChecks';
import { buildLaporanAggregate } from '../lib/server/reportQueries';

const { db, close } = await createTestD1();
const harness = createRestoreApplyHarness(db);
const { execute, reset, seedSeparateArchive } = harness;

// Reproduced valid JSON is not a valid receipt or a valid business row.
await assertMalformedWholeArchivePreflight(harness);

try {
	cliPreflightRegressions();
	await preflightInvariantRegressions(db, harness);
	await stagedPosParityRegressions(db, harness);
	await reset();
	await execute();
	await execute();
	assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM buku_kas').first('n'), 1);
	assert.equal(
		await db.prepare('SELECT restored_from_archive FROM buku_kas').first('restored_from_archive'),
		1
	);
	assert.equal(
		(await buildLaporanAggregate(db, 'samarinda', '2025-12-01', '2025-12-01')).summary.pendapatan,
		40000
	);
	// Receipt/payment changes must conflict rather than silently overwrite a sale.
	for (const changed of [{ metode_bayar: 'non-tunai' }, { receipt_snapshot: '{"total":1}' }]) {
		assert.equal(
			diffAgainstExisting([header], new Map([['bk', { ...header, ...changed }]]), BK_FIELDS)
				.conflict.length,
			1
		);
	}
	assert.equal(
		diffAgainstExisting(
			[{ id: 'tk', snapshot_tambahan: '[]' }],
			new Map([['tk', { id: 'tk', snapshot_tambahan: '[1]' }]]),
			TK_FIELDS
		).conflict.length,
		1
	);
	for (const change of ['metode_bayar', 'nominal']) {
		await reset();
		const builtBeforeConcurrentWrite = buildRestoreChunks(archive);
		// A row appears AFTER the client preflight/generation but BEFORE atomic apply.
		await db
			.prepare(
				`INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal,metode_bayar) VALUES('bk','samarinda','2025-12-01T01:00:00Z','catat','in','pendapatan_usaha',?,?)`
			)
			.bind(change === 'nominal' ? 99999 : 40000, change === 'metode_bayar' ? 'non-tunai' : 'tunai')
			.run();
		await assert.rejects(() => applyRestorePlan(db, builtBeforeConcurrentWrite));
		assert.equal(
			await db
				.prepare('SELECT total_nominal FROM ringkasan_kas_arsip_harian')
				.first('total_nominal'),
			40000
		);
		assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM pengaturan').first('n'), 0);
	}
	// Baris identik sudah ada di live (dipulihkan arsip lain): job baru tetap menjalankan
	// guard + INSERT final di atas baris itu, sukses tanpa duplikat dan tanpa menimpa.
	await reset();
	await execute();
	const firstRestore = await db.prepare('SELECT * FROM buku_kas').first();
	await seedSeparateArchive('arc-identical');
	await execute({ ...archive, meta: { ...archive.meta, archive_id: 'arc-identical' } });
	assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM buku_kas').first('n'), 1);
	assert.deepEqual(await db.prepare('SELECT * FROM buku_kas').first(), firstRestore);
	await reset();
	await db
		.prepare(
			"CREATE TRIGGER fail_restore BEFORE INSERT ON buku_kas BEGIN SELECT RAISE(ABORT,'injected restore failure'); END"
		)
		.run();
	await assert.rejects(() => execute());
	assert.equal(
		await db.prepare('SELECT total_nominal FROM ringkasan_kas_arsip_harian').first('total_nominal'),
		40000
	);
	assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM buku_kas').first('n'), 0);
	await reset();
	const pos = { ...archive, buku_kas: [{ ...header, sumber: 'pos' }] };
	await assert.rejects(() => execute(pos)); // required retained POS summary missing
	assert.equal(
		await db.prepare('SELECT COUNT(*) AS n FROM ringkasan_kas_arsip_harian').first('n'),
		1
	);
	await db
		.prepare(
			"INSERT INTO ringkasan_penjualan_harian(id,cabang_id,tanggal_penjualan,jumlah_transaksi,jumlah_item,penjualan_kotor,penjualan_tunai) VALUES('day','samarinda','2025-12-01',1,1,40000,40000)"
		)
		.run();
	await execute(pos);
	await execute(pos);
	assert.equal(
		(await buildLaporanAggregate(db, 'samarinda', '2025-12-01', '2025-12-01')).summary.pendapatan,
		40000
	);
	assert.throws(
		() => buildRestoreChunks({ ...archive, buku_kas: [{ ...header, cabang_id: 'berau' }] }),
		/Cabang/
	);
	assert.throws(
		() =>
			buildRestoreChunks({
				...archive,
				buku_kas: [{ ...header, stock_policy_mode: 'ignored', stock_policy_revision: null }]
			}),
		/Pasangan policy/
	);
	// Preflight seluruh field bisnis — invalid = zero live-ledger changes.
	for (const [name, mutate, pattern] of [
		['not-a-date', { waktu: 'not-a-date' }, /Waktu/],
		['credit', { tipe: 'credit' }, /Tipe/],
		['pairing', { jenis: 'beban_usaha' }, /Pasangan tipe\/jenis/],
		['sumber', { sumber: 'inventaris' }, /Sumber/],
		['negatif', { nominal: -100 }, /Nominal/],
		['nan', { nominal: 'bukan-angka' }, /Nominal/],
		['receipt-rusak', { receipt_snapshot: '{rusak' }, /Snapshot struk/]
	] as Array<[string, Record<string, unknown>, RegExp]>) {
		await reset();
		assert.throws(
			() => buildRestoreChunks({ ...archive, buku_kas: [{ ...header, ...mutate }] }),
			pattern,
			name
		);
		assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM buku_kas').first('n'), 0, name);
		assert.equal(
			await db.prepare('SELECT COUNT(*) AS n FROM ringkasan_kas_arsip_harian').first('n'),
			1,
			name
		);
	}
	await reset();
	assert.throws(
		() => buildRestoreChunks({ ...archive, buku_kas: [{ id: 'tanpa-nominal' }] }),
		/Nominal/,
		'field hilang'
	);
	await reset();
	assert.throws(
		() =>
			buildRestoreChunks({
				...archive,
				meta: { ...archive.meta, counts: { buku_kas: 99, transaksi_kasir: 0 } }
			}),
		/Counts/,
		'count mismatch'
	);
	// Detail invalid (orphan/qty/cabang) juga zero-change.
	for (const [name, detail, pattern] of [
		['orphan', { id: 'tk', jumlah: 1, nominal: 100 }, /Orphan/],
		['qty-nol', { id: 'tk', buku_kas_id: 'bk', jumlah: 0, nominal: 100 }, /Jumlah/],
		[
			'cabang-detail',
			{ id: 'tk', buku_kas_id: 'bk', cabang_id: 'berau', jumlah: 1, nominal: 100 },
			/Cabang detail/
		]
	] as Array<[string, Record<string, unknown>, RegExp]>) {
		await reset();
		assert.throws(
			() => buildRestoreChunks({ ...archive, transaksi_kasir: [detail] }),
			pattern,
			name
		);
		assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM buku_kas').first('n'), 0, name);
	}
	// Rp100000 valid terlihat benar di laporan setelah restore.
	await reset();
	await db
		.prepare('UPDATE ringkasan_kas_arsip_harian SET total_nominal = 100000 WHERE id = ?')
		.bind('sum')
		.run();
	const validSeratus = {
		...archive,
		meta: { ...archive.meta, counts: { buku_kas: 1, transaksi_kasir: 0 } },
		buku_kas: [{ ...header, id: 'bk100', nominal: 100000 }],
		transaksi_kasir: []
	};
	await execute(validSeratus);
	assert.equal(
		(await buildLaporanAggregate(db, 'samarinda', '2025-12-01', '2025-12-01')).summary.pendapatan,
		100000
	);
	await numberedRestoreRegressions(db, harness);
	console.log(
		'restore-apply-tests: actual SQL retry/parity/number validation/counters/collision/late rollback/aggregates passed',
		process.argv.includes('--d1') ? '(workerd D1)' : '(SQLite)'
	);
} finally {
	await close();
}
