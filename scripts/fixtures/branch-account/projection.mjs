import assert from 'node:assert/strict';
import { restoreOwnedSnapshot } from './restore-snapshot.mjs';
import { setTimeout as sleep } from 'node:timers/promises';

export async function verifyShiftProjection({
	saleCount,
	customTotal,
	controlStatus,
	nonCashSales,
	ownerShift,
	shiftId,
	db,
	branch,
	customLine,
	owner,
	other
}) {
	const salesTotal = saleCount * 10000 + customTotal;
	assert.deepEqual((await controlStatus()).shift.salesSummary, {
		cashSales: salesTotal - nonCashSales,
		nonCashSales,
		expectedCash: 100000 + salesTotal - nonCashSales,
		saleCount
	});
	await ownerShift('PATCH', { id: shiftId }, 'closed');
	await ownerShift('PATCH', { id: shiftId }, 'replayed');
	assert.deepEqual((await controlStatus()).shift, { state: 'closed' });
	// No Cron or private drain call: the durable alarm must project the entire shift.
	const closedRow = () =>
		db
			.prepare('SELECT is_active FROM sesi_toko WHERE cabang_id=? AND id=?')
			.bind(branch, shiftId)
			.first('is_active');
	// More than three events need the next scheduled alarm, not a manual drain.
	const deadline = performance.now() + (saleCount > 1 ? 80_000 : 20_000);
	while ((await closedRow()) !== 0 && performance.now() < deadline) await sleep(250);
	const total = await db
		.prepare(
			'SELECT COUNT(*) AS n,SUM(nominal) AS total FROM buku_kas WHERE cabang_id=? AND id_sesi_toko=?'
		)
		.bind(branch, shiftId)
		.first();
	assert.deepEqual({ ...total }, { n: saleCount, total: salesTotal });
	if (branch === 'berau') {
		const { results } = await db
			.prepare(
				`SELECT t.produk_id, t.nama_kustom, t.jumlah, t.nominal
					FROM transaksi_kasir t JOIN buku_kas b
					ON b.id = t.buku_kas_id AND b.cabang_id = t.cabang_id
					WHERE t.cabang_id = ? AND b.idempotency_key = ? AND t.nama_kustom = ?`
			)
			.bind(branch, 'kiosk:pos-qris-fixture', customLine.customName)
			.all();
		assert.deepEqual(
			results.map((row) => ({ ...row })),
			[
				{
					produk_id: null,
					nama_kustom: customLine.customName,
					jumlah: customLine.qty,
					nominal: customTotal
				}
			]
		);
	}
	assert.equal(
		await db
			.prepare('SELECT is_active FROM sesi_toko WHERE cabang_id=? AND id=?')
			.bind(branch, shiftId)
			.first('is_active'),
		0
	);
	assert.equal(
		await db
			.prepare("SELECT stok FROM produk WHERE cabang_id=? AND id='juice'")
			.bind(branch)
			.first('stok'),
		5 - saleCount
	);
	const day = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
	const report = await owner.fetch(`/api/reports/aggregate?start_date=${day}&end_date=${day}`);
	assert.equal(report.status, 200);
	assert.equal((await report.json()).summary.pendapatan, salesTotal);
	const wrongReport = await owner.fetch(
		`/api/reports/aggregate?branch=${other}&start_date=${day}&end_date=${day}`
	);
	assert.equal(wrongReport.status, 403);
	await wrongReport.body?.cancel();
}

export async function verifyLegacyRollback({
	branch,
	source,
	db,
	owner,
	shiftId,
	saleCount,
	runtime
}) {
	const legacyOpen = (target) =>
		target
			.prepare(
				"INSERT INTO sesi_toko(id,cabang_id,waktu_buka,kas_awal,is_active) VALUES('legacy-reopened',?,'2026-01-01T00:00:00Z',0,1)"
			)
			.bind(branch)
			.run();
	await assert.rejects(() => legacyOpen(source), /KIOS_CUTOVER_PAUSED/);
	await assert.rejects(() => legacyOpen(db), /KIOS_CUTOVER_PAUSED/);
	const [coordinator, rollback] = await Promise.all([
		owner.fetch('/api/perangkat-kasir'),
		runtime.getD1Database('ROLLBACK_FIXTURE', 'cutover-fixtures')
	]);
	assert.equal(coordinator.status, 200);
	assert.deepEqual(await coordinator.json(), { shift: 'closed', pending: 0, paused: false });
	await restoreOwnedSnapshot(db, rollback);
	const readLedger = (target) =>
		target
			.prepare(
				'SELECT nominal,receipt_snapshot,nomor_harian FROM buku_kas WHERE cabang_id=? AND id_sesi_toko=?'
			)
			.bind(branch, shiftId)
			.all();
	const [original, restored, legacy] = await Promise.all([
		readLedger(db),
		readLedger(rollback),
		readLedger(source)
	]);
	assert.equal(original.results.length, saleCount);
	for (const saleRow of original.results) {
		assert.equal(saleRow.nominal, 10000);
		assert.ok(saleRow.receipt_snapshot);
		assert.ok(saleRow.nomor_harian > 0);
	}
	assert.deepEqual(restored.results, original.results);
	assert.deepEqual(legacy.results, []);
	// Reopen only the verified rollback copy. Both other local D1s remain fenced.
	await rollback.prepare('DELETE FROM kiosk_shift_cutover WHERE cabang_id=?').bind(branch).run();
	await legacyOpen(rollback);
	await assert.rejects(() => legacyOpen(db), /KIOS_CUTOVER_PAUSED/);
	await assert.rejects(() => legacyOpen(source), /KIOS_CUTOVER_PAUSED/);
	console.log(
		'cutover-fixtures: Balikpapan export/replay ulang menyimpan transaksi, struk, nomor pesanan, dan stok'
	);
}

export async function verifyArchive({ db, branch, owner, bucket, setCorruptArchiveReadback }) {
	const oldId = 'archive-shared-fixture';
	await db
		.prepare(
			"INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,nominal,jenis) VALUES(?,?,'2024-06-01T02:00:00Z','manual','pemasukan',3000,'usaha')"
		)
		.bind(oldId, branch)
		.run();
	const csrfOwner = (await (await owner.fetch('/api/csrf')).json()).token;
	const archived = await owner.fetch('/api/archive', {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'x-csrf-token': csrfOwner },
		body: JSON.stringify({ before_year: 2025 })
	});
	const result = await archived.json();
	assert.equal(archived.status, 200, JSON.stringify(result));
	assert.equal(result.count, 1);
	assert.match(result.key, new RegExp(`^arsip/${branch}/`));
	const snapshot = await bucket.get(result.key);
	assert.equal(snapshot.customMetadata.branch, branch);
	assert.equal(
		await db
			.prepare('SELECT id FROM buku_kas WHERE cabang_id=? AND id=?')
			.bind(branch, oldId)
			.first('id'),
		null
	);
	const download = await owner.fetch(
		`/api/archive/download?${new URLSearchParams({ job_id: result.job_id })}`
	);
	assert.equal(download.status, 200);
	assert.deepEqual(await download.json(), await snapshot.json());
	if (branch === 'berau') {
		await db
			.prepare(
				"INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,nominal,jenis) VALUES('archive-corrupt',?,'2023-06-01T02:00:00Z','manual','pemasukan',3000,'usaha')"
			)
			.bind(branch)
			.run();
		setCorruptArchiveReadback(true);
		try {
			const failed = await owner.fetch('/api/archive', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-csrf-token': csrfOwner },
				body: JSON.stringify({ before_year: 2024 })
			});
			assert.equal(failed.status, 500);
			await failed.body?.cancel();
			assert.equal(
				await db
					.prepare("SELECT nominal FROM buku_kas WHERE cabang_id=? AND id='archive-corrupt'")
					.bind(branch)
					.first('nominal'),
				3000
			);
		} finally {
			setCorruptArchiveReadback(false);
		}
	}
	return { csrfOwner };
}
