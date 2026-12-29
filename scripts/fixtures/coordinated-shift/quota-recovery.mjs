import assert from 'node:assert/strict';

export async function verifyActivation({ db, branch, post }) {
	await db
		.prepare(
			`INSERT INTO produk(id,cabang_id,nama,harga,stok,lacak_stok,lacak_bahan,is_active) VALUES ('juice','${branch}','Jus',10000,20,1,0,1)`
		)
		.run();
	assert.equal((await post(branch, 'activate', null)).failed, true);
	// Provision a disposable Worker key without publishing a Pages catalog.
	await post(branch, 'sale-token', null);
	await db
		.prepare(
			`INSERT INTO pengaturan(id,cabang_id,kunci,pin) VALUES ('kiosk-pin-fixture','${branch}',NULL,'9876')`
		)
		.run();
	assert.match((await post(branch, 'activate', null)).error, /PIN lama/);
	assert.equal(
		await db
			.prepare(`SELECT cabang_id FROM kiosk_shift_cutover WHERE cabang_id='${branch}'`)
			.first(),
		null
	);
	await db
		.prepare(
			`UPDATE pengaturan SET pin=NULL,pin_hash=? WHERE cabang_id='${branch}' AND id='kiosk-pin-fixture'`
		)
		.bind(await post(branch, 'fixture-pin-hash', '9876'))
		.run();
	await db
		.prepare(
			`INSERT INTO sesi_toko(id,cabang_id,waktu_buka,kas_awal,is_active) VALUES ('pilot-legacy-open','${branch}','2026-01-01T00:00:00Z',0,1)`
		)
		.run();
	assert.match((await post(branch, 'activate', null)).error, /KIOS_SHIFT_STILL_OPEN/);
	assert.equal(
		await db
			.prepare(`SELECT cabang_id FROM kiosk_shift_cutover WHERE cabang_id='${branch}'`)
			.first(),
		null
	);
	await db
		.prepare(`DELETE FROM sesi_toko WHERE id='pilot-legacy-open' AND cabang_id='${branch}'`)
		.run();
	assert.deepEqual(await post(branch, 'activate', null), { ok: true, status: 'initialized' });
	assert.deepEqual(await post(branch, 'activate', null), {
		ok: true,
		status: 'already-initialized'
	});
}

export async function verifyRestoredArchive({ db, branch, backends, post }) {
	const id = crypto.randomUUID();
	await db
		.prepare(
			`INSERT INTO archive_jobs(id,cabang_id,before_year,cutoff,status,owner_token,lease_expires_at,created_at,updated_at)
					VALUES(?,?,2025,'2025-01-01','uploading',?,?,'2025-01-01','2025-01-01')`
		)
		.bind(id, branch, crypto.randomUUID(), Date.now() + 600000)
		.run();
	const archive = (action) =>
		backends.get(branch).bridge('/owner/archive-job', { branch, input: { id, action } });
	const open = () =>
		post(branch, 'owner/shift-open', {
			branch,
			actorId: 'owner',
			id: 'archive-race',
			pin: '9876',
			openingCash: 0
		});
	assert.equal((await archive('reserve')).status, 200);
	assert.equal((await open()).status, 'archiving');
	// Neither an early release nor a lost owner's response can un-fence an active D1 batch.
	assert.equal((await archive('release')).status, 200);
	assert.equal((await open()).status, 'archiving');
	await db
		.prepare('UPDATE archive_jobs SET lease_expires_at=0 WHERE cabang_id=? AND id=?')
		.bind(branch, id)
		.run();
	assert.equal((await open()).status, 'opened');
	assert.equal(
		await db
			.prepare('SELECT status FROM archive_jobs WHERE cabang_id=? AND id=?')
			.bind(branch, id)
			.first('status'),
		'orphan'
	);
	// Shift opening has not reached D1: the coordinator must still deny a reservation.
	assert.equal((await archive('reserve')).status, 409);
	assert.equal(
		(
			await post(branch, 'owner/shift-close', {
				branch,
				actorId: 'owner',
				id: 'archive-race',
				pin: '9876'
			})
		).status,
		'closed'
	);
	assert.equal((await archive('reserve')).status, 409);
	await post(branch, 'project', null);
	// Simulate a lost release after commit, followed by a restore before the next open.
	await db
		.prepare("UPDATE archive_jobs SET status='uploading' WHERE cabang_id=? AND id=?")
		.bind(branch, id)
		.run();
	assert.equal((await archive('reserve')).status, 200);
	for (const status of ['completed', 'restored']) {
		await db
			.prepare('UPDATE archive_jobs SET status=? WHERE cabang_id=? AND id=?')
			.bind(status, branch, id)
			.run();
	}
	const nextId = 'after-restored-archive';
	assert.equal(
		(
			await post(branch, 'owner/shift-open', {
				branch,
				actorId: 'owner',
				id: nextId,
				pin: '9876',
				openingCash: 0
			})
		).status,
		'opened'
	);
	assert.equal(
		(
			await post(branch, 'owner/shift-close', {
				branch,
				actorId: 'owner',
				id: nextId,
				pin: '9876'
			})
		).status,
		'closed'
	);
	await post(branch, 'project', null);
}

export async function verifyQuotaRecovery({ post, branch, db, testBrowser, quota, index }) {
	const head = await post(branch, 'projection-peek', null);
	assert.match((await post(branch, 'rollback', null)).error, /Sinkronisasi kios belum selesai/);
	assert.deepEqual(await post(branch, 'projection-peek', null), head);
	const shiftId = head.record.shift.id;
	assert.equal((await post(branch, 'project', null)).failed, true);
	assert.deepEqual(await post(branch, 'projection-peek', null), head);
	await post(branch, 'quota', null);
	for (let tick = 0; tick < 3; tick++)
		assert.deepEqual(await post(branch, 'project', null), { ok: true });
	assert.equal(await post(branch, 'projection-peek', null), null);
	const totals = await db
		.prepare(
			`SELECT COUNT(*) AS n,SUM(nominal) AS total FROM buku_kas WHERE cabang_id='${branch}' AND id_sesi_toko=?`
		)
		.bind(shiftId)
		.first();
	assert.equal(totals.n, 2);
	assert.equal(totals.total, 20000);
	if (testBrowser) {
		const completed = await db
			.prepare(
				"SELECT COUNT(*) AS n FROM buku_kas WHERE cabang_id=? AND id_sesi_toko=? AND preparation_state='done'"
			)
			.bind(branch, shiftId)
			.first();
		const replayPrepared = branch === 'berau' && quota === 'read';
		assert.equal(completed.n, replayPrepared ? 2 : 1);
		if (replayPrepared) {
			const replay = await db
				.prepare('SELECT preparation_state FROM buku_kas WHERE cabang_id=? AND idempotency_key=?')
				.bind(branch, 'kiosk:offline-racik-replay')
				.all();
			assert.deepEqual(replay.results, [{ preparation_state: 'done' }]);
			console.log('racik: prepared replay visible on second device before D1 and projected once');
		}
	}
	assert.equal(
		(await db.prepare(`SELECT stok FROM produk WHERE cabang_id='${branch}' AND id='juice'`).first())
			.stok,
		18 - 2 * index
	);
}
