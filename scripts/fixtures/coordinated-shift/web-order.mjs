import assert from 'node:assert/strict';

export async function verifyWebOrder({ dispatchPost, branch, post, fields, db }) {
	const command = (input) => dispatchPost(`/${branch}/web-order?recovery`, { branch, input });
	const webOrder = {
		action: 'accept',
		orderId: 'ZT-ABC234',
		actorId: 'cashier-one',
		total: 10000,
		customerName: 'Uji web (ZT-ABC234)',
		lines: [{ productId: 'juice', qty: 1, unitPrice: 10000, portion: 'reguler', addOnIds: [] }]
	};
	assert.equal((await command(webOrder)).status, 409, 'requires an open coordinated shift');
	const opened = await post(branch, 'owner/shift-open', {
		branch,
		actorId: 'owner',
		id: 'web-pickup-local',
		openingCash: 0
	});
	assert.equal(opened.status, 'opened');
	assert.equal((await command({ ...webOrder, expiresAt: 1 })).status, 409);
	assert.equal((await command({ ...webOrder, total: 9000 })).status, 409);
	assert.equal(
		(await command({ ...webOrder, lines: [{ ...webOrder.lines[0], unitPrice: 9000 }] })).status,
		409
	);
	assert.equal(
		(
			await post(branch, 'device/sale', {
				...fields,
				id: 'web:ZT-ABC234',
				shiftId: 'web-pickup-local',
				productId: 'juice',
				qty: 1,
				unitPrice: 10000,
				payment: 'qris'
			})
		).status,
		'rejected'
	);
	// Ketika QRIS memegang keempat unit, pembeli lain dan kasir tidak bisa memakai stok itu.
	const hold = (orderId, qty) =>
		dispatchPost(`/${branch}/web-orders/stock?recovery`, {
			branch,
			input: {
				items: [{ ...webOrder.lines[0], qty }],
				held: [],
				heldIds: [],
				reservation: { orderId, token: 'reserve-' + orderId, expiresAt: Date.now() + 1_800_000 }
			}
		});
	assert.deepEqual(await (await hold(webOrder.orderId, 1)).json(), {
		available: true,
		reservedOrderId: webOrder.orderId
	});
	assert.deepEqual(await (await hold('ZT-REJ234', 3)).json(), {
		available: true,
		reservedOrderId: 'ZT-REJ234'
	});
	assert.deepEqual(await (await hold('ZT-ORD234', 1)).json(), { available: false });
	const cash = await post(branch, 'device/sale', {
		...fields,
		id: 'ordinary-cash-sale',
		shiftId: 'web-pickup-local',
		productId: 'juice',
		qty: 1,
		unitPrice: 10000,
		payment: 'tunai',
		cash: 10000
	});
	assert.equal(cash.status, 'rejected');
	assert.match(cash.message, /stok/i);
	const accepted = await Promise.all(
		[webOrder, { ...webOrder, actorId: 'cashier-two' }].map(async (input) => {
			const response = await command(input);
			assert.equal(response.status, 200);
			return response.json();
		})
	);
	assert.deepEqual(accepted.map(({ status }) => status).sort(), ['recorded', 'replayed']);
	assert.equal(accepted[0].orderNumber, accepted[1].orderNumber);
	const { sale, orderNumber } = accepted[0];
	assert.equal(sale.total, webOrder.total);
	assert.ok(Number.isSafeInteger(sale.committedAt) && sale.committedAt > 0);
	assert.deepEqual(accepted[1].sale, sale);
	const replay = { status: 'replayed', orderNumber, sale };
	assert.deepEqual(await (await command({ ...webOrder, expiresAt: 1 })).json(), replay);
	assert.deepEqual(
		await (await command({ action: 'reject', orderId: webOrder.orderId })).json(),
		replay
	);
	assert.deepEqual(await (await command({ action: 'reject', orderId: 'ZT-REJ234' })).json(), {
		status: 'rejected'
	});
	assert.deepEqual(await (await hold('ZT-ORD234', 1)).json(), { available: false });
	await command({ action: 'cancelled', orderId: 'ZT-REJ234' });
	assert.deepEqual(await (await hold('ZT-ORD234', 4)).json(), { available: false });
	assert.deepEqual(await (await command({ ...webOrder, orderId: 'ZT-REJ234' })).json(), {
		status: 'rejected'
	});
	assert.equal(
		(await post(branch, 'device/session', fields)).shiftStatus.salesSummary.nonCashSales,
		10000
	);
	for (let tick = 0; tick < 2; tick++)
		assert.deepEqual(await post(branch, 'project', null), { ok: true });
	const projected = await db
		.prepare(
			'SELECT nominal, nomor_harian, waktu FROM buku_kas WHERE cabang_id=? AND idempotency_key=?'
		)
		.bind(branch, 'kiosk:web:ZT-ABC234')
		.all();
	assert.deepEqual(projected.results, [
		{
			nominal: 10000,
			nomor_harian: orderNumber,
			waktu: new Date(sale.committedAt).toISOString()
		}
	]);
	assert.equal(
		await db
			.prepare("SELECT stok FROM produk WHERE cabang_id=? AND id='juice'")
			.bind(branch)
			.first('stok'),
		3
	);
	assert.equal(
		(
			await post(branch, 'owner/shift-close', {
				branch,
				actorId: 'owner',
				id: 'web-pickup-local'
			})
		).status,
		'closed'
	);
	assert.deepEqual(await post(branch, 'project', null), { ok: true });
	console.log('coordinated-shift: web sale, replay, projection and stock verified');
}

export async function verifyOwnerCatalog({ dispatchPost, branch, db }) {
	// Catalog command via DO: insert -> update price -> deactivate, all projected via permit.
	const catInsert = await dispatchPost(`/${branch}/owner/catalog?recovery`, {
		branch,
		input: {
			action: 'insert',
			rows: [
				{
					id: 'alpukat-do',
					nama: 'Jus Alpukat',
					harga: 22000,
					harga_jumbo: 27000,
					is_active: 1
				}
			]
		}
	});
	assert.equal(catInsert.status, 200);
	const { sequence, ...receipt } = await catInsert.json();
	assert.ok(Number.isSafeInteger(sequence) && sequence > 0);
	assert.deepEqual(receipt, { ok: true, pending_sync: false });
	assert.deepEqual(
		{
			...(await db
				.prepare(
					"SELECT nama, harga, harga_jumbo, is_active FROM produk WHERE cabang_id=? AND id='alpukat-do'"
				)
				.bind(branch)
				.first())
		},
		{ nama: 'Jus Alpukat', harga: 22000, harga_jumbo: 27000, is_active: 1 }
	);
	const catUpdate = await dispatchPost(`/${branch}/owner/catalog?recovery`, {
		branch,
		input: {
			action: 'update',
			target: { id: 'alpukat-do' },
			fields: { harga: 23000 }
		}
	});
	assert.equal(catUpdate.status, 200);
	assert.equal((await catUpdate.json()).sequence, sequence + 1);
	assert.equal(
		await db
			.prepare("SELECT harga FROM produk WHERE cabang_id=? AND id='alpukat-do'")
			.bind(branch)
			.first('harga'),
		23000
	);
	const catDeactivate = await dispatchPost(`/${branch}/owner/catalog?recovery`, {
		branch,
		input: { action: 'deactivate', id: 'alpukat-do' }
	});
	assert.equal(catDeactivate.status, 200);
	assert.equal((await catDeactivate.json()).sequence, sequence + 2);
	assert.equal(
		await db
			.prepare("SELECT is_active FROM produk WHERE cabang_id=? AND id='alpukat-do'")
			.bind(branch)
			.first('is_active'),
		0
	);
	console.log('coordinated-shift: DO catalog insert, update, deactivate verified');
}
