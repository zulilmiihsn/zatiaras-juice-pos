import assert from 'node:assert/strict';

// Pertahankan satu entri yang sudah masuk D1 agar drain berikutnya mengulang komit yang sama.
export async function interruptSaleProjection(db, branch, post) {
	const head = await post(branch, 'projection-peek', null);
	assert.equal(head.kind, 'sale-recorded');
	const { request, receipt, orderNumber, orderDate } = head.record;
	const readSale = () =>
		db
			.prepare(
				`SELECT b.id, b.transaction_id, b.nominal, b.nomor_harian, b.tanggal_nomor, b.receipt_snapshot,
					(SELECT COUNT(*) FROM transaksi_kasir t
					 WHERE t.cabang_id=b.cabang_id AND t.buku_kas_id=b.id) AS details,
					(SELECT COUNT(*) FROM produk_mutasi m
					 WHERE m.cabang_id=b.cabang_id AND m.referensi_id=b.transaction_id) AS movements
				 FROM buku_kas b WHERE b.cabang_id=? AND b.idempotency_key=?`
			)
			.bind(branch, `kiosk:${request.id}`)
			.first();
	assert.equal(await readSale(), null);
	assert.deepEqual(await post(branch, 'fixture-sale-before-ack', null), {
		sequence: head.sequence
	});
	const committed = await readSale();
	assert.equal(committed.nominal, 10000);
	assert.equal(committed.nomor_harian, orderNumber);
	assert.equal(committed.tanggal_nomor, orderDate);
	assert.equal(committed.details, 1);
	assert.equal(committed.movements, 1);
	// Pengaturan cetak diisi saat proyeksi. Isi penjualan harus tetap persis sama.
	assert.deepEqual({ ...JSON.parse(committed.receipt_snapshot), settings: null }, receipt);
	assert.equal((await post(branch, 'projection-peek', null)).sequence, head.sequence);
	return async () => {
		assert.deepEqual(await readSale(), committed, 'Retry mengubah transaksi yang sudah masuk D1');
	};
}

// Hold one D1 insert to prove that the coordinator, not the lagging projection, fences close.
export async function verifyCatatLedger(db, branch, post, dispatchPost, fields, profile, password) {
	const { token } = await post(branch, 'device/enroll', profile);
	const { sid } = await post(branch, 'device/login', {
		token,
		username: profile.username,
		password
	});
	assert.ok(sid && sid !== fields.sid && token !== fields.token);
	const otherPhone = { branch, token, sid };
	const id = 'catat-shift';
	const owner = { branch, actorId: 'owner', id };
	const firstPhone = await post(branch, 'device/session', fields);
	assert.equal(firstPhone.userId, profile.userId);
	const actor = { role: 'kasir', userId: firstPhone.userId, username: profile.username };
	const expense = {
		id: 'catat-out',
		sumber: 'catat',
		id_sesi_toko: id,
		waktu: '2026-12-01T08:00:00.000Z',
		tipe: 'out',
		jenis: 'beban_usaha',
		metode_bayar: 'tunai',
		nominal: 7500,
		deskripsi: 'Belanja es'
	};
	const record = (overrides = {}, user = actor) =>
		dispatchPost(`/${branch}/ledger/catat?recovery`, {
			branch,
			input: { entry: { ...expense, ...overrides }, actor: user }
		});
	const active = () =>
		db
			.prepare('SELECT is_active FROM sesi_toko WHERE cabang_id=? AND id=?')
			.bind(branch, id)
			.first('is_active');
	assert.equal(
		(await post(branch, 'owner/shift-open', { ...owner, openingCash: 100000 })).status,
		'opened'
	);
	await post(branch, 'project', null);
	assert.equal(await active(), 1);
	// Without an ID-conflict check there is no commitment; the phone keeps its original ID.
	await post(branch, 'quota', 'read');
	try {
		assert.equal((await record()).status, 503);
		assert.equal(await post(branch, 'projection-peek', null), null);
		const check = await post(branch, 'device/session', otherPhone);
		assert.equal(check.shiftStatus.salesSummary.expectedCash, 100000);
	} finally {
		await post(branch, 'quota', null);
	}
	await db
		.prepare(
			"CREATE TRIGGER fixture_catat_hold BEFORE INSERT ON buku_kas WHEN NEW.id='catat-out' BEGIN SELECT RAISE(ABORT, 'fixture: pending Catat'); END"
		)
		.run();
	try {
		const duplicates = await Promise.all([record(), record()]);
		const results = await Promise.all(duplicates.map((response) => response.json()));
		assert.equal(results.filter((result) => result.duplicate === false).length, 1);
		assert.ok(results.every((result) => result.ok && result.pending_sync));
		assert.equal((await record({ nominal: 7501 })).status, 409);
		assert.equal((await record({}, { ...actor, userId: 'other' })).status, 409);
		assert.equal(
			(await record({ id: 'catat-in', tipe: 'in', jenis: 'lainnya', nominal: 3000 })).status,
			200
		);
		assert.equal((await record({ id: 'catat-qris', metode_bayar: 'qris' })).status, 200);
		const { shiftStatus } = await post(branch, 'device/session', otherPhone);
		assert.deepEqual((await post(branch, 'device/session', fields)).shiftStatus, shiftStatus);
		assert.deepEqual(shiftStatus.salesSummary, {
			cashSales: 0,
			nonCashSales: 0,
			saleCount: 0,
			manualCashOut: 7500,
			manualCashIn: 3000,
			expectedCash: 95500
		});
		assert.equal(
			(await post(branch, 'device/shift-close', { ...otherPhone, id, pin: '9876' })).status,
			'closed'
		);
		assert.equal(await active(), 1, 'D1 has not yet received the closing event');
		assert.equal((await record({ id: 'catat-after-close' })).status, 409);
		assert.equal((await (await record()).json()).duplicate, true);
		assert.equal((await post(branch, 'projection-peek', null)).kind, 'catat-recorded');
	} finally {
		await db.prepare('DROP TRIGGER fixture_catat_hold').run();
	}
	const beforeAck = await post(branch, 'fixture-catat-before-ack', null);
	assert.equal((await post(branch, 'projection-peek', null)).sequence, beforeAck.sequence);
	await post(branch, 'project', null);
	const closing = await post(branch, 'projection-peek', null);
	assert.equal(closing.kind, 'shift-closed');
	assert.equal(closing.record.salesSummary.expectedCash, 95500);
	await post(branch, 'project', null);
	assert.equal(await active(), 0);
	assert.equal(await post(branch, 'projection-peek', null), null);
	assert.deepEqual(await (await record()).json(), {
		ok: true,
		duplicate: true,
		pending_sync: false
	});
	const totals = await db
		.prepare(
			`SELECT COUNT(*) AS n, SUM(CASE WHEN metode_bayar='tunai'
			THEN CASE WHEN tipe='in' THEN nominal ELSE -nominal END ELSE 0 END) AS delta
		 FROM buku_kas WHERE cabang_id=? AND id_sesi_toko=? AND sumber='catat'`
		)
		.bind(branch, id)
		.first();
	assert.deepEqual({ ...totals }, { n: 3, delta: -4500 });
	console.log(
		`coordinated-shift: ${branch} Catat replay, delayed projection and cash close verified`
	);
}
