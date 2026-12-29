import assert from 'node:assert/strict';
import type { D1Database } from '@cloudflare/workers-types';
import { decodeReceiptSnapshot } from '../../lib/utils/receiptSnapshot.js';
import {
	buildRestoreChunks,
	diffAgainstExisting,
	BK_FIELDS,
	TK_FIELDS
} from '../../../scripts/restore-archive-lib.mjs';
import { applyRestoreFinal, applyRestorePlan, applyRestoreStages } from './restorePlan';
import { buildLaporanAggregate } from '../../lib/server/reportQueries';
import { allocateNomorHarian } from '../../lib/server/checkout/nomorHarian';
import {
	BASE_RESTORE_ARCHIVE as archive,
	NUMBERED_ARCHIVE as numberedArchive,
	NUMBERED_HEADER as numberedHeader,
	type RestoreApplyHarness,
	type RestoreArchive
} from './restoreApplyHarness';

export async function stagedPosParityRegressions(
	db: D1Database,
	harness: RestoreApplyHarness
): Promise<void> {
	const { execute, reset, seedNumberedRestore, snapshotRestoreState } = harness;
	await seedNumberedRestore();
	await execute(numberedArchive);
	const protectedRows = async () => ({
		headers: (
			await db.prepare(`SELECT id,${BK_FIELDS.join(',')} FROM buku_kas ORDER BY id`).all()
		).results.map((row) => ({ ...row })),
		details: (
			await db.prepare(`SELECT id,${TK_FIELDS.join(',')} FROM transaksi_kasir ORDER BY id`).all()
		).results.map((row) => ({ ...row })),
		counter: await db.prepare('SELECT terakhir FROM pos_nomor_harian').first('terakhir'),
		report: (await buildLaporanAggregate(db, 'samarinda', '2025-12-01', '2025-12-01')).summary
	});
	const expected = await protectedRows();
	await seedNumberedRestore();
	const beforeStage = await snapshotRestoreState();
	const planned = buildRestoreChunks(numberedArchive, { now: '2026-10-07T00:00:00Z' }, 1);
	for (const stage of planned.chunks) {
		await db.batch(stage.statements.map((sql) => db.prepare(sql)));
		assert.deepEqual(await snapshotRestoreState(), beforeStage);
	}
	await assert.rejects(applyRestoreFinal(db, planned, ["SELECT json('late-pos-final-failure')"]));
	assert.deepEqual(await snapshotRestoreState(), beforeStage);
	await applyRestoreFinal(db, planned);
	assert.deepEqual(
		await protectedRows(),
		expected,
		'Atomic staged POS must retain every receipt/preparation/policy/provenance/number/HPP field and report parity'
	);
	const committed = await snapshotRestoreState();
	await applyRestorePlan(db, planned);
	assert.deepEqual(await snapshotRestoreState(), committed);
	await reset();
}

export async function numberedRestoreRegressions(
	db: D1Database,
	harness: RestoreApplyHarness
): Promise<void> {
	const { execute, seedNumberedRestore, seedSeparateArchive, snapshotRestoreState } = harness;
	// Modern restore preserves the permanent sale identity and completion/receipt content.
	for (const initialCounter of [null, 12]) {
		await seedNumberedRestore();
		if (initialCounter !== null) {
			await db
				.prepare(
					"INSERT INTO pos_nomor_harian(cabang_id,tanggal,terakhir) VALUES('samarinda','2025-12-01',?)"
				)
				.bind(initialCounter)
				.run();
		}
		const summaryBefore = await buildLaporanAggregate(db, 'samarinda', '2025-12-01', '2025-12-01');
		await execute(numberedArchive);
		await execute(numberedArchive);
		const restored = await db
			.prepare(
				'SELECT id,transaction_id,idempotency_key,nomor_harian,tanggal_nomor,receipt_snapshot,nominal,jumlah,preparation_state,preparation_revision,preparation_completed_at,preparation_completed_by FROM buku_kas'
			)
			.first();
		assert.deepEqual(
			restored && { ...restored },
			Object.fromEntries(
				Object.keys(restored ?? {}).map((key) => [
					key,
					numberedHeader[key as keyof typeof numberedHeader]
				])
			),
			'Modern daily number and permanent sale content must survive restore/retry'
		);
		const restoredReceipt = decodeReceiptSnapshot(restored?.receipt_snapshot);
		assert.equal(restoredReceipt?.total_amount, 40_000, 'receipt total survives archive restore');
		assert.equal(restoredReceipt?.cash_received, 50_000, 'cash received survives archive restore');
		assert.equal(restoredReceipt?.change, 10_000, 'change survives archive restore');
		assert.equal(restoredReceipt?.settings?.nama_toko, 'Fixture at sale');
		assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM buku_kas').first('n'), 1);
		assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM transaksi_kasir').first('n'), 1);
		const detail = await db
			.prepare('SELECT jumlah,nominal,harga,snapshot_hpp,nominal_hpp FROM transaksi_kasir')
			.first();
		assert.deepEqual(detail && { ...detail }, {
			jumlah: 2,
			nominal: 40000,
			harga: 20000,
			snapshot_hpp: '{"total":12000}',
			nominal_hpp: 12000
		});
		assert.deepEqual(
			await buildLaporanAggregate(db, 'samarinda', '2025-12-01', '2025-12-01'),
			summaryBefore
		);
		const expectedCounter = initialCounter ?? 7;
		assert.equal(
			await db.prepare('SELECT terakhir FROM pos_nomor_harian').first('terakhir'),
			expectedCounter
		);
		assert.equal(await allocateNomorHarian(db, 'samarinda', '2025-12-01'), expectedCounter + 1);
		assert.equal(
			await db.prepare("SELECT status FROM archive_jobs WHERE id='arc'").first('status'),
			'restored'
		);
	}

	// An unfinished order keeps its Diproses mark; archives written before v4 never stored it.
	const inFlight = {
		...numberedHeader,
		preparation_state: 'pending',
		preparation_completed_at: null,
		preparation_completed_by: null
	};
	for (const [version, startedAt, expected] of [
		[4, '2025-12-01T01:00:00Z', '2025-12-01T01:00:00Z'],
		[4, undefined, null],
		[3, undefined, null]
	] as const) {
		await seedNumberedRestore();
		await execute({
			...numberedArchive,
			meta: { ...numberedArchive.meta, schema_version: version },
			buku_kas: [{ ...inFlight, preparation_started_at: startedAt }]
		});
		const stored = await db
			.prepare('SELECT preparation_state,preparation_started_at FROM buku_kas')
			.first();
		assert.deepEqual(
			stored && { ...stored },
			{ preparation_state: 'pending', preparation_started_at: expected },
			`v${version} in-flight order restore`
		);
	}
	await seedNumberedRestore();
	assert.throws(
		() =>
			buildRestoreChunks({
				...numberedArchive,
				buku_kas: [{ ...inFlight, preparation_started_at: 'not-a-date' }]
			}),
		/preparation_started_at/
	);

	// Legacy data stays unnumbered and never causes counter allocation.
	for (const legacyFields of [{}, { nomor_harian: null, tanggal_nomor: null }]) {
		await seedNumberedRestore();
		const { nomor_harian: _number, tanggal_nomor: _date, ...legacyHeader } = numberedHeader;
		await execute({ ...numberedArchive, buku_kas: [{ ...legacyHeader, ...legacyFields }] });
		const legacy = await db.prepare('SELECT nomor_harian,tanggal_nomor FROM buku_kas').first();
		assert.deepEqual(legacy && { ...legacy }, { nomor_harian: null, tanggal_nomor: null });
		assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM pos_nomor_harian').first('n'), 0);
	}

	await seedNumberedRestore();
	const beforeInvalid = await snapshotRestoreState();
	for (const malformed of [{ nomor_harian: null }, { tanggal_nomor: undefined }]) {
		assert.throws(
			() =>
				buildRestoreChunks({ ...numberedArchive, buku_kas: [{ ...numberedHeader, ...malformed }] }),
			/Pasangan nomor harian row bk tidak lengkap/
		);
	}
	for (const nomor of [
		0,
		-1,
		1.5,
		Infinity,
		NaN,
		'',
		'   ',
		'no-number',
		true,
		{},
		Number.MAX_SAFE_INTEGER + 1
	]) {
		assert.throws(
			() =>
				buildRestoreChunks({
					...numberedArchive,
					buku_kas: [{ ...numberedHeader, nomor_harian: nomor }]
				}),
			/Nomor harian row bk tidak valid/
		);
	}
	for (const date of [
		'2026-02-30',
		'2025-02-29',
		'2026-13-01',
		'2026-1-01',
		'2026-10-02T00:00:00Z',
		20261002
	]) {
		assert.throws(
			() =>
				buildRestoreChunks({
					...numberedArchive,
					buku_kas: [{ ...numberedHeader, tanggal_nomor: date }]
				}),
			/Tanggal nomor row bk tidak valid/
		);
	}
	assert.throws(
		() =>
			buildRestoreChunks({
				...numberedArchive,
				buku_kas: [{ ...numberedHeader, sumber: 'catat' }]
			}),
		/Nomor harian row bk hanya untuk POS/
	);
	assert.deepEqual(await snapshotRestoreState(), beforeInvalid);
	for (const nomor of ['007', 1000]) {
		await seedNumberedRestore();
		await execute({ ...numberedArchive, buku_kas: [{ ...numberedHeader, nomor_harian: nomor }] });
		assert.equal(
			await db.prepare('SELECT nomor_harian FROM buku_kas').first('nomor_harian'),
			Number(nomor)
		);
		assert.equal(
			await db.prepare('SELECT terakhir FROM pos_nomor_harian').first('terakhir'),
			Number(nomor)
		);
	}

	// Preflight and atomic guards both reject changing official numbers on the same sale.
	for (const changed of [{ nomor_harian: 8 }, { tanggal_nomor: '2025-12-02' }]) {
		await seedNumberedRestore();
		await execute(numberedArchive);
		const existing = await db.prepare('SELECT * FROM buku_kas').first<Record<string, unknown>>();
		assert.ok(existing);
		// Arsip terpisah: archive_id sama dengan isi lain sudah ditolak lebih awal
		// (RESTORE_SOURCE_CONFLICT); di sini yang diuji guard final atomik.
		await seedSeparateArchive('arc-conflict');
		const conflictingArchive = {
			...numberedArchive,
			meta: { ...numberedArchive.meta, archive_id: 'arc-conflict' },
			buku_kas: [{ ...numberedHeader, ...changed }]
		};
		assert.equal(
			diffAgainstExisting(conflictingArchive.buku_kas, new Map([['bk', existing]]), BK_FIELDS)
				.conflict.length,
			1
		);
		const before = await snapshotRestoreState();
		// Sentinel guard SQLite tampil sebagai "malformed JSON"; tahapnya yang dibuktikan:
		// staging lolos (tak ada konflik sumber), batch final atomik yang menolak.
		const conflictPlan = buildRestoreChunks(conflictingArchive);
		await applyRestoreStages(db, conflictPlan);
		await assert.rejects(() => applyRestoreFinal(db, conflictPlan));
		assert.deepEqual(await snapshotRestoreState(), before);
	}

	// A collision at INSERT must roll back earlier header/detail and archive cleanup.
	await seedNumberedRestore();
	await db
		.prepare(
			"INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal,nomor_harian,tanggal_nomor,stock_policy_mode,stock_policy_revision) VALUES('collision','samarinda','2025-12-01T02:00:00Z','pos','in','pendapatan_usaha',9000,7,'2025-12-01','tracked',0)"
		)
		.run();
	await db
		.prepare(
			"INSERT INTO pos_nomor_harian(cabang_id,tanggal,terakhir) VALUES('samarinda','2025-12-01',2)"
		)
		.run();
	const collisionBefore = await snapshotRestoreState();
	const collisionArchive: RestoreArchive = {
		...numberedArchive,
		meta: { ...numberedArchive.meta, counts: { buku_kas: 2, transaksi_kasir: 2 } },
		buku_kas: [
			{
				...numberedHeader,
				id: 'first-in-batch',
				transaction_id: 'first-sale',
				idempotency_key: 'first-key',
				nomor_harian: 6
			},
			numberedHeader
		],
		transaksi_kasir: [
			{
				...numberedArchive.transaksi_kasir![0],
				id: 'first-detail',
				buku_kas_id: 'first-in-batch',
				transaction_id: 'first-sale'
			},
			numberedArchive.transaksi_kasir![0]
		]
	};
	assert.doesNotThrow(
		() => buildRestoreChunks(collisionArchive),
		'Collision must reach actual SQL, not fail preflight'
	);
	await assert.rejects(() => execute(collisionArchive), /UNIQUE constraint failed/);
	assert.deepEqual(await snapshotRestoreState(), collisionBefore);
	assert.throws(
		() =>
			buildRestoreChunks({
				...numberedArchive,
				meta: { ...numberedArchive.meta, counts: { buku_kas: 2, transaksi_kasir: 1 } },
				buku_kas: [
					numberedHeader,
					{ ...numberedHeader, id: 'duplicate-number', nomor_harian: '007' }
				]
			}),
		/Nomor harian duplikat dalam arsip: samarinda\/2025-12-01\/7/
	);

	// This failure is after INSERTs and counter advancement, not the preflight guard.
	await seedNumberedRestore();
	await execute(archive);
	// Arsip terpisah: jalur chunk (benar) menolak archive_id sama dengan isi berbeda.
	await seedSeparateArchive('arc-late');
	await db
		.prepare(
			"INSERT INTO pos_nomor_harian(cabang_id,tanggal,terakhir) VALUES('samarinda','2025-12-01',2)"
		)
		.run();
	const lateHeader = { ...numberedHeader, id: 'late-sale' };
	const lateArchive: RestoreArchive = {
		...numberedArchive,
		meta: { ...numberedArchive.meta, archive_id: 'arc-late' },
		buku_kas: [lateHeader],
		transaksi_kasir: numberedArchive.transaksi_kasir?.map((row) => ({
			...row,
			buku_kas_id: lateHeader.id
		}))
	};
	const built = buildRestoreChunks(lateArchive);
	const lateBefore = await snapshotRestoreState();
	try {
		await db
			.prepare(
				"CREATE TRIGGER fail_restore_marker BEFORE INSERT ON pengaturan WHEN NEW.kunci = 'archive_restore_arc-late' BEGIN SELECT CASE WHEN (SELECT terakhir FROM pos_nomor_harian WHERE cabang_id='samarinda' AND tanggal='2025-12-01')=7 THEN RAISE(ABORT, 'injected late restore failure') ELSE RAISE(ABORT, 'restore counter did not advance before marker') END; END"
			)
			.run();
		await assert.rejects(() => applyRestorePlan(db, built), /injected late restore failure/);
		assert.deepEqual(await snapshotRestoreState(), lateBefore);
		assert.equal(await db.prepare('SELECT terakhir FROM pos_nomor_harian').first('terakhir'), 2);
	} finally {
		await db.prepare('DROP TRIGGER IF EXISTS fail_restore_marker').run();
	}
}
