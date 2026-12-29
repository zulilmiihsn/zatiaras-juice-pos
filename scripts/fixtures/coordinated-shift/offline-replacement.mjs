import assert from 'node:assert/strict';

export async function verifyOfflineReplacement(db, branch, post, dispatchPost, fields, cashierId) {
	const shiftId = 'replacement-shift';
	const owner = { branch, actorId: 'owner', id: shiftId };
	assert.equal(
		(await post(branch, 'owner/shift-open', { ...owner, openingCash: 0 })).status,
		'opened'
	);
	const selection = {
		productId: 'juice',
		qty: 1,
		unitPrice: 9000,
		portion: 'reguler',
		addOnIds: []
	};
	const sale = {
		id: 'offline-rejected',
		shiftId,
		payment: 'tunai',
		cash: 10000,
		lines: [selection]
	};
	const corrected = {
		...sale,
		id: 'offline-corrected',
		lines: [{ ...selection, unitPrice: 10000 }]
	};
	const input = {
		actorId: owner.actorId,
		cashierId,
		sale,
		corrected,
		reason: 'Harga katalog berubah'
	};
	const replace = (override = {}) =>
		dispatchPost(`/${branch}/owner/sale-replace?recovery`, {
			branch,
			input: { ...input, ...override }
		});
	const submit = (draft, offlineLedger = true) =>
		post(branch, 'device/sale', { ...fields, ...draft, offlineLedger, expectedUserId: cashierId });
	const lookup = (draft) =>
		post(branch, 'device/review', { ...fields, ...draft, expectedUserId: cashierId });
	assert.equal((await submit(sale, false)).status, 'rejected');
	assert.equal((await replace()).status, 409, 'online rejection is not offline evidence');
	assert.equal((await submit(sale)).status, 'rejected');
	assert.equal((await submit({ ...corrected, id: sale.id })).status, 'rejected');
	assert.equal((await replace({ cashierId: 'other' })).status, 409);
	assert.equal((await replace({ sale: { ...sale, cash: 20000 } })).status, 409);
	assert.equal((await replace({ corrected: { ...corrected, shiftId: 'other' } })).status, 400);
	assert.equal((await replace({ corrected: { ...corrected, id: sale.id } })).status, 400);
	assert.equal((await replace({ corrected: { ...corrected, lines: sale.lines } })).status, 409);
	const insufficient = {
		...corrected,
		cash: 990000,
		lines: [{ ...corrected.lines[0], qty: 99 }]
	};
	assert.equal((await replace({ corrected: insufficient })).status, 409);
	assert.deepEqual(await lookup(sale), { ok: true, status: 'absent', shiftActive: true });
	const oldId = await db
		.prepare(
			"SELECT idempotency_key FROM buku_kas WHERE cabang_id=? AND idempotency_key LIKE 'kiosk:%' LIMIT 1"
		)
		.bind(branch)
		.first('idempotency_key');
	const historical = await replace({ corrected: { ...corrected, id: oldId.slice(6) } });
	assert.equal(historical.status, 409);
	assert.match((await historical.json()).message, /sudah tercatat di pusat/);
	const duplicate = await Promise.all([replace(), replace()]);
	const proofs = await Promise.all(duplicate.map((response) => response.json()));
	assert.equal(duplicate[0].status, 200, JSON.stringify(proofs[0]));
	assert.deepEqual(proofs[0], proofs[1]);
	const proof = proofs[0];
	assert.equal(proof.status, 'replaced');
	assert.equal(proof.originalSaleId, sale.id);
	assert.equal(proof.receiptId, corrected.id);
	assert.equal(proof.cashierId, cashierId);
	assert.equal(proof.branch, branch);
	assert.equal(proof.actorId, input.actorId);
	assert.equal(proof.reason, input.reason);
	assert.ok(Number.isFinite(Date.parse(proof.replacedAt)));
	assert.deepEqual(proof.corrected, corrected);
	assert.equal(proof.receipt.total_amount, 10000);
	assert.deepEqual(await lookup(sale), { ok: true, ...proof });
	assert.deepEqual(await submit(sale), { ok: true, ...proof });
	assert.equal((await submit({ ...corrected, id: sale.id })).status, 'rejected');
	assert.equal((await lookup({ ...sale, cash: 20000 })).status, 'conflict');
	assert.equal(
		(await replace({ corrected: { ...corrected, id: 'other-replacement' } })).status,
		409
	);
	assert.equal((await replace({ reason: 'Berbeda' })).status, 409);
	const second = { ...sale, id: 'another-rejected' };
	assert.equal((await submit(second)).status, 'rejected');
	assert.equal((await replace({ sale: second })).status, 409, 'cannot reuse a booked replacement');
	assert.equal((await submit(corrected)).status, 'replayed');
	assert.equal((await post(branch, 'owner/shift-close', owner)).status, 'closed');
	assert.equal(
		(await replace({ sale: second, corrected: { ...corrected, id: 'after-close' } })).status,
		409
	);
	assert.deepEqual(await lookup(second), { ok: true, status: 'absent', shiftActive: false });
	await post(branch, 'project', null);
	assert.deepEqual(await (await replace()).json(), proof);
	assert.deepEqual(await lookup(sale), { ok: true, ...proof });
	const rows = await db
		.prepare(
			'SELECT idempotency_key,nominal,preparation_state FROM buku_kas WHERE cabang_id=? AND id_sesi_toko=?'
		)
		.bind(branch, shiftId)
		.all();
	assert.deepEqual(
		rows.results.map((row) => ({ ...row })),
		[{ idempotency_key: 'kiosk:' + corrected.id, nominal: 10000, preparation_state: 'pending' }]
	);
	assert.equal(
		await db
			.prepare("SELECT stok FROM produk WHERE cabang_id=? AND id='juice'")
			.bind(branch)
			.first('stok'),
		3
	);
	console.log(
		`coordinated-shift: ${branch} offline owner replacement, replay and conflict verified`
	);
}
