import assert from 'node:assert/strict';

export async function verifySaleRecording({ post, device1, s1, opened, device2, s2 }) {
	const close = (device, session, id) =>
		post('berau', 'device/shift-close', { token: device.token, sid: session.sid, id });
	assert.equal((await close(device1, s1, opened[0].shift.id)).ok, false);
	assert.equal((await close(device2, s2, 'wrong-shift')).status, 'conflict');
	const { token: priceToken, catalog } = await post('berau', 'sale-token', null);
	const publishCatalog = (snapshot) =>
		post('berau', 'device/catalog', { branch: 'berau', catalog: snapshot });
	assert.equal((await publishCatalog({ ...catalog, branch: 'samarinda' })).ok, false);
	assert.equal((await publishCatalog(catalog)).status, 'updated');
	assert.equal(
		(
			await publishCatalog({
				...catalog,
				fetched_at: new Date(Date.parse(catalog.fetched_at) - 1000).toISOString()
			})
		).status,
		'unchanged'
	);
	const sale = {
		id: 'sale-0001',
		shiftId: opened[0].shift.id,
		payment: 'tunai',
		cash: 30000,
		items: [{ product_id: 'juice', jumlah: 2, product_price_token: priceToken }]
	};
	const sendSale = (input) => post('berau', 'sale', input);
	assert.equal((await sendSale({ ...sale, cash: 1 })).saleError, 400);
	assert.equal((await post('samarinda', 'sale', sale)).saleError, 400);
	assert.equal((await sendSale(sale)).saleError, 409);
	await post('berau', 'seed-numbering', 42);
	const sales = await Promise.all([sendSale(sale), sendSale(sale)]);
	assert.equal((await post('berau', 'seed-numbering', 2)).lastNumber, 42);
	assert.deepEqual(sales.map((r) => r.status).sort(), ['recorded', 'replayed']);
	assert.deepEqual(sales[0].receipt, sales[1].receipt);
	assert.equal(sales[0].receipt.total_amount, 20000);
	assert.equal(sales[0].receipt.change, 10000);
	assert.equal((await sendSale({ ...sale, cash: 31000 })).saleError, 409);
	const checkout = {
		branch: 'berau',
		token: device2.token,
		sid: s2.sid,
		id: 'sale-qris',
		shiftId: sale.shiftId,
		productId: 'juice',
		qty: 2,
		unitPrice: 10000,
		payment: 'qris'
	};
	const deviceSession = await post('berau', 'device/session', {
		branch: 'berau',
		token: device2.token,
		sid: s2.sid
	});
	assert.deepEqual(deviceSession.products, [
		{
			id: 'juice',
			nama: 'Jus',
			harga: 10000,
			hargaJumbo: 15000,
			addOns: [{ id: 'jelly', nama: 'Jeli', harga: 2000 }]
		}
	]);
	assert.equal(deviceSession.offlineCashGrant?.branch, 'berau');
	assert.equal(deviceSession.offlineCashGrant?.userId, deviceSession.userId);
	assert.equal(deviceSession.offlineCashGrant?.shiftId, sale.shiftId);
	assert.equal(deviceSession.offlineCashGrant?.catalogExpiresAt, deviceSession.catalogExpiresAt);
	const { issuedAt, expiresAt } = deviceSession.offlineCashGrant;
	assert.equal(expiresAt - issuedAt, 24 * 60 * 60 * 1000);
	assert.ok(expiresAt <= deviceSession.catalogExpiresAt);
	assert.equal((await post('berau', 'device/sale', { ...checkout, sid: s1.sid })).ok, false);
	assert.equal(
		(await post('berau', 'device/sale', { ...checkout, unitPrice: 1 })).status,
		'rejected'
	);
	const cartCheckout = {
		...checkout,
		lines: [
			{ productId: 'juice', qty: 1, unitPrice: 10000 },
			{ productId: 'juice', qty: 1, unitPrice: 17000, portion: 'jumbo', addOnIds: ['jelly'] },
			{ customName: 'Es kelapa', qty: 2, unitPrice: 5000 }
		]
	};
	return { cartCheckout, sales, deviceSession, catalog, close, sendSale, sale, checkout };
}

export async function verifyCartReview({
	post,
	cartCheckout,
	sales,
	deviceSession,
	catalog,
	check,
	device2,
	s2
}) {
	assert.equal(
		(
			await post('berau', 'device/sale', {
				...cartCheckout,
				lines: [{ ...cartCheckout.lines[1], addOnIds: ['unavailable'] }]
			})
		).status,
		'rejected'
	);
	const qris = await post('berau', 'device/sale', cartCheckout);
	const repeatedQris = await post('berau', 'device/sale', cartCheckout);
	assert.equal(qris.receipt.items.length, 3);
	assert.equal(qris.receipt.total_amount, 37000);
	assert.equal(qris.receipt.items[1].harga_dasar, 15000);
	assert.equal(qris.receipt.items[1].tambahan[0].id, 'jelly');
	assert.equal(repeatedQris.status, 'replayed');
	assert.equal(sales[0].orderNumber, 43);
	assert.equal(qris.orderNumber, 44);
	assert.equal(repeatedQris.orderNumber, 44);
	assert.deepEqual(repeatedQris.receipt, qris.receipt);
	assert.equal(qris.status, 'recorded');
	const review = (fields) =>
		post('berau', 'device/review', {
			...cartCheckout,
			expectedUserId: deviceSession.userId,
			...fields
		});
	const found = await review();
	assert.equal(found.status, 'recorded');
	assert.equal(found.orderNumber, qris.orderNumber);
	assert.deepEqual(found.receipt, qris.receipt);
	assert.equal((await review({ lines: cartCheckout.lines.slice(0, 1) })).status, 'conflict');
	assert.equal((await review({ expectedUserId: 'other-cashier' })).ok, false);
	for (let attempt = 0; attempt < 2; attempt++) {
		const missing = await review({ id: 'sale-never-sent' });
		assert.equal(missing.status, 'absent', 'Pemeriksaan tidak boleh mencatat penjualan');
		assert.equal(missing.shiftActive, true);
	}
	assert.equal(
		(await review({ id: 'sale-never-sent', shiftId: 'other-shift' })).shiftActive,
		false
	);
	const mixedFeed = await post('berau', 'production', { branch: 'berau', action: 'list' });
	const mixedOrders = mixedFeed.orders.filter((order) => order.key === 'kiosk:' + cartCheckout.id);
	assert.equal(mixedOrders.length, 1);
	assert.deepEqual(
		mixedOrders[0].items.map(({ nama, tambahan }) => ({ nama, tambahan })),
		[
			{ nama: 'Jus (Reguler)', tambahan: [] },
			{ nama: 'Jus (Jumbo)', tambahan: [{ nama: 'Jeli' }] },
			{ nama: 'Es kelapa', tambahan: [] }
		]
	);
	const catalogExpiry = await post('berau', 'fixture-catalog', '2000-01-01T00:00:00.000Z');
	try {
		const recovered = await post('berau', 'device/sale', cartCheckout);
		assert.equal(recovered.status, 'replayed', 'Retry tidak bergantung pada katalog terbaru');
		assert.equal(recovered.orderNumber, qris.orderNumber);
		assert.deepEqual(recovered.receipt, qris.receipt);
		const mismatched = await post('berau', 'device/sale', {
			...cartCheckout,
			lines: [...cartCheckout.lines.slice(0, 2), { ...cartCheckout.lines[2], unitPrice: 1 }]
		});
		assert.equal(mismatched.status, 'rejected');
		assert.equal(mismatched.receipt, undefined);
		const newSale = await post('berau', 'device/sale', {
			...cartCheckout,
			id: 'sale-expired-catalog'
		});
		assert.equal(newSale.status, 'rejected');
	} finally {
		assert.equal(catalogExpiry, '2000-01-01T00:00:00.000Z');
		await post('berau', 'fixture-catalog', catalog.expires_at);
	}
	const extraSoldOut = await post('berau', 'device/sale', {
		...cartCheckout,
		id: 'sale-extra-sold-out',
		lines: [cartCheckout.lines[1]]
	});
	assert.equal(extraSoldOut.status, 'rejected');
	assert.match(extraSoldOut.message, /Stok bahan/);
	const salesSummary = {
		cashSales: 20000,
		nonCashSales: 37000,
		saleCount: 2,
		expectedCash: 120000
	};
	assert.deepEqual((await check(device2.token, s2.sid)).shiftStatus.salesSummary, salesSummary);
	return { salesSummary };
}

export async function verifyClosingAndProjection({
	close,
	device2,
	s2,
	opened,
	salesSummary,
	post,
	check,
	open,
	sendSale,
	sale,
	login,
	device1,
	checkout
}) {
	const closures = await Promise.all([
		close(device2, s2, opened[0].shift.id),
		close(device2, s2, opened[0].shift.id)
	]);
	assert.deepEqual(closures.map((r) => r.status).sort(), ['closed', 'replayed']);
	assert.deepEqual(closures[0].shift, closures[1].shift);
	assert.deepEqual(closures[0].shift.salesSummary, salesSummary);
	const peek = () => post('berau', 'projection-peek', null);
	const ack = (seq) => post('berau', 'projection-ack', seq);
	const firstEvent = await peek();
	assert.equal(firstEvent.sequence, 1);
	assert.equal(firstEvent.record.shift.id, opened[0].shift.id);
	assert.equal(await ack(2), false, 'cannot skip unsynchronized shift open');
	assert.deepEqual(await peek(), firstEvent, 'without confirmed commit the head stays put');
	for (const [index, kind] of [
		'shift-opened',
		'sale-recorded',
		'sale-recorded',
		'shift-closed'
	].entries()) {
		const event = await peek();
		assert.equal(event.sequence, index + 1);
		assert.equal(event.kind, kind);
		assert.equal(await ack(event.sequence), true);
		assert.equal(await ack(event.sequence), true);
	}
	assert.equal(await peek(), null);
	assert.equal((await check(device2.token, s2.sid)).shiftStatus.state, 'closed');
	assert.equal((await open(device2, s2, 'b')).status, 'replayed');
	assert.equal((await check(device2.token, s2.sid)).shiftStatus.state, 'closed');
	assert.equal((await sendSale(sale)).status, 'replayed');
	assert.equal((await sendSale({ ...sale, id: 'sale-0003' })).saleError, 409);
	const next = await open(device2, s2, 'next');
	assert.equal(next.status, 'opened');
	assert.equal((await close(device2, s2, opened[0].shift.id)).status, 'replayed');
	assert.equal((await check(device2.token, s2.sid)).shiftStatus.id, 'next');
	const freshS1 = await login(device1.token);
	assert.ok(freshS1.ok);
	const competingSale = (device, session, id) =>
		post('berau', 'device/sale', {
			...checkout,
			id,
			shiftId: 'next',
			token: device.token,
			sid: session.sid
		});
	const competing = await Promise.all([
		competingSale(device1, freshS1, 'sale-stock-1'),
		competingSale(device2, s2, 'sale-stock-2')
	]);
	assert.deepEqual(competing.map((result) => result.status).sort(), ['recorded', 'rejected']);
	assert.match(competing.find((result) => result.status === 'rejected').message, /Stok produk/);
	const [lastSale, lastClose] = await Promise.all([
		sendSale({
			...sale,
			id: 'sale-last',
			shiftId: 'next',
			items: [{ ...sale.items[0], jumlah: 1 }]
		}),
		close(device2, s2, 'next')
	]);
	assert.equal(lastClose.status, 'closed');
	assert.ok(lastSale.status === 'recorded' || lastSale.saleError === 409);
	assert.equal(lastClose.shift.salesSummary.saleCount, lastSale.status === 'recorded' ? 2 : 1);
	assert.equal(
		lastClose.shift.salesSummary.expectedCash,
		lastSale.status === 'recorded' ? 110000 : 100000
	);
	for (let i = 0; i < 5; i++) await login(device1.token, 'invalid');
	assert.equal((await login(device1.token)).ok, false);
	await post('berau', 'device/revoke', { token: device2.token });
	assert.equal((await check(device2.token, s2.sid)).ok, false);
}
