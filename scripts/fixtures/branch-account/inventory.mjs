import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

export async function verifyIgnoredStockPolicy({
	branch,
	db,
	ownerShift,
	requestBody,
	cashierPost,
	owner,
	csrfOwner,
	browser,
	cashierToken,
	other
}) {
	const stockApi = `/api/pengaturan/stok?branch=${branch}`;
	const stockBalance = () =>
		db
			.prepare('SELECT stok FROM produk WHERE cabang_id=? AND id=?')
			.bind(branch, 'juice')
			.first('stok');
	const available = await stockBalance();
	assert.ok(Number.isInteger(available) && available > 0 && available < 99);
	const inventoryShift = 'stock-policy-fixture';
	await ownerShift('POST', { id: inventoryShift, openingCash: 0 }, 'opened');
	const item = requestBody.sale.lines[0];
	const lastStock = await cashierPost({
		...requestBody,
		sale: {
			...requestBody.sale,
			id: 'last-stock-fixture',
			shiftId: inventoryShift,
			cash: available * item.unitPrice,
			lines: [{ ...item, qty: available }]
		}
	});
	assert.equal(lastStock.status, 200, await lastStock.clone().text());
	const pendingSale = {
		...requestBody,
		sale: {
			...requestBody.sale,
			id: 'ignored-stock-fixture',
			shiftId: inventoryShift,
			cash: item.qty * item.unitPrice,
			lines: [item]
		}
	};
	assert.equal((await cashierPost(pendingSale)).status, 409);
	const before = (await (await owner.fetch(stockApi)).json()).data;
	assert.equal(before.mode, 'tracked');
	const disable = (caller = owner, token = csrfOwner, target = branch) =>
		caller.fetch('/api/pengaturan/stok', {
			method: 'PUT',
			headers: { 'content-type': 'application/json', 'x-csrf-token': token },
			body: JSON.stringify({
				branch: target,
				mode: 'ignored',
				expected_revision: before.revision
			})
		});
	assert.equal((await disable(owner, '')).status, 403);
	assert.equal((await disable(browser, cashierToken)).status, 403);
	assert.equal((await disable(owner, csrfOwner, other)).status, 403);
	for (const response of await Promise.all([disable(), disable()])) {
		assert.equal(response.status, 200, await response.clone().text());
		const { data } = await response.json();
		assert.equal(data.mode, 'ignored');
		assert.equal(data.revision, before.revision + 1);
	}
	assert.equal((await (await browser.fetch(stockApi)).json()).data.mode, 'ignored');
	const postDisable = await cashierPost(pendingSale);
	assert.equal(postDisable.status, 200, await postDisable.clone().text());
	const ignoredReceipt = await postDisable.json();
	assert.equal(ignoredReceipt.receiptId, pendingSale.sale.id);
	assert.deepEqual(await (await cashierPost(pendingSale)).json(), ignoredReceipt);
	const projectedSale = () =>
		db
			.prepare('SELECT stock_policy_mode FROM buku_kas WHERE cabang_id = ? AND idempotency_key = ?')
			.bind(branch, `kiosk:${pendingSale.sale.id}`)
			.first('stock_policy_mode');
	const until = performance.now() + 80000;
	while (!(await projectedSale()) && performance.now() < until) await sleep(250);
	assert.equal(await projectedSale(), 'ignored');
	assert.equal(await stockBalance(), 0);
	assert.equal(
		await db
			.prepare('SELECT COUNT(*) AS n FROM stock_policy_transitions WHERE cabang_id = ?')
			.bind(branch)
			.first('n'),
		1
	);

	const reconApi = '/api/pengaturan/stok/reconciliation';
	const reconRequest = (path, method, body, caller = owner, token = csrfOwner) =>
		caller.fetch(path, {
			method,
			headers: { 'content-type': 'application/json', 'x-csrf-token': token },
			body: JSON.stringify(body)
		});
	const created = await reconRequest(reconApi, 'POST', { branch });
	assert.equal(created.status, 200, await created.clone().text());
	const job = (await created.json()).data;
	const jobPath = `${reconApi}/${job.id}`;
	const finalize = (caller = owner, token = csrfOwner, target = branch) =>
		reconRequest(
			`${jobPath}/finalize`,
			'POST',
			{ branch: target, expected_policy_revision: job.expected_policy_revision },
			caller,
			token
		);
	assert.equal((await finalize()).status, 409, 'all counts must be supplied');
	const counted = await reconRequest(`${jobPath}/items`, 'PUT', {
		branch,
		items: job.items.map((item) => ({
			entity_type: item.entity_type,
			entity_id: item.entity_id,
			counted_quantity: item.entity_id === 'juice' ? 1 : 0
		}))
	});
	assert.equal(counted.status, 200, await counted.clone().text());
	assert.equal((await finalize(owner, '')).status, 403);
	assert.equal((await finalize(browser, cashierToken)).status, 403);
	assert.equal((await finalize(owner, csrfOwner, other)).status, 403);
	assert.equal((await finalize()).status, 409, 'an open shift must block inventory replacement');
	await ownerShift('PATCH', { id: inventoryShift }, 'closed');
	return { finalize, stockApi, stockBalance, job, pendingSale, reconRequest, item };
}

export async function verifyStockReconciliation({
	owner,
	db,
	finalize,
	stockApi,
	stockBalance,
	control,
	shiftHeaders,
	branch,
	job,
	ownerShift,
	pendingSale,
	cashierPost
}) {
	const pending = async () => (await (await owner.fetch('/api/perangkat-kasir')).json()).pending;
	const emptyBy = performance.now() + 75000;
	while ((await pending()) !== 0 && performance.now() < emptyBy) await sleep(250);
	assert.equal(await pending(), 0, 'closing shift must project before re-enabling');
	await db
		.prepare(
			`CREATE TRIGGER fail_recount_projection BEFORE UPDATE ON stock_policy
				WHEN NEW.mode = 'tracked' BEGIN SELECT RAISE(ABORT, 'FIXTURE_RECOUNT_FAILURE'); END`
		)
		.run();
	try {
		assert.equal((await finalize()).status, 503);
		assert.equal((await (await owner.fetch(stockApi)).json()).data.mode, 'ignored');
		assert.equal(await stockBalance(), 0);
		assert.equal(await pending(), 1);
		const blocked = await owner.fetch(control, {
			method: 'POST',
			headers: shiftHeaders,
			body: JSON.stringify({ id: 'blocked-for-recount', openingCash: 0 })
		});
		assert.equal(blocked.status, 409);
		assert.match((await blocked.json()).message, /Rekonsiliasi stok belum selesai/);
	} finally {
		await db.prepare('DROP TRIGGER fail_recount_projection').run();
	}
	for (const response of await Promise.all([finalize(), finalize()])) {
		assert.equal(response.status, 200, await response.clone().text());
		assert.equal((await response.json()).data.status, 'applied');
	}
	assert.equal((await (await owner.fetch(stockApi)).json()).data.mode, 'tracked');
	assert.equal(await stockBalance(), 1);
	assert.equal(
		await db
			.prepare('SELECT COUNT(*) AS n FROM produk_mutasi WHERE cabang_id = ? AND referensi_id = ?')
			.bind(branch, job.id)
			.first('n'),
		1
	);
	const trackedShift = 'after-reconciliation-fixture';
	await ownerShift('POST', { id: trackedShift, openingCash: 0 }, 'opened');
	const saleAfterRecount = {
		...pendingSale,
		sale: { ...pendingSale.sale, id: 'after-recount-sale', shiftId: trackedShift }
	};
	assert.equal((await cashierPost(saleAfterRecount)).status, 200);
	assert.equal(
		(
			await cashierPost({
				...saleAfterRecount,
				sale: { ...saleAfterRecount.sale, id: 'above-reconciled-stock' }
			})
		).status,
		409
	);
	return { saleAfterRecount, trackedShift };
}

export async function verifyIngredientPurchase({
	owner,
	csrfOwner,
	branch,
	reconRequest,
	saleAfterRecount,
	item,
	cashierPost,
	browser,
	cashierToken,
	other,
	db,
	ownerShift,
	trackedShift
}) {
	const purchaseInput = {
		bahan_id: 'fixture-syrup',
		arah: 'tambah',
		jumlah: 100,
		satuan: 'gram',
		operation_key: 'syrup-purchase-fixture',
		update_hpp: true,
		kas: { nominal: 5000, jenis: 'beban_usaha', metode_bayar: 'tunai' }
	};
	const buy = (payload = purchaseInput, caller = owner, token = csrfOwner, target = branch) =>
		reconRequest('/api/bahan/purchase', 'POST', { branch: target, payload }, caller, token);
	const syrupSale = {
		...saleAfterRecount,
		sale: {
			...saleAfterRecount.sale,
			id: 'syrup-replenished-sale',
			cash: 15000,
			lines: [{ ...item, productId: 'syrup-menu', unitPrice: 15000, qty: 1 }]
		}
	};
	assert.equal((await cashierPost(syrupSale)).status, 409);
	assert.equal((await buy(purchaseInput, owner, '')).status, 403);
	assert.equal((await buy(purchaseInput, browser, cashierToken)).status, 403);
	assert.equal((await buy(purchaseInput, owner, csrfOwner, other)).status, 403);
	const ingredient = () =>
		db
			.prepare('SELECT stok_saat_ini, biaya_per_satuan FROM bahan WHERE cabang_id = ? AND id = ?')
			.bind(branch, purchaseInput.bahan_id)
			.first();
	const purchaseLedger = () =>
		db
			.prepare('SELECT id, nominal FROM buku_kas WHERE cabang_id = ? AND idempotency_key = ?')
			.bind(branch, `purchase:${purchaseInput.operation_key}`)
			.first();
	await db
		.prepare(
			`CREATE TRIGGER fail_purchase_projection BEFORE INSERT ON buku_kas
				WHEN NEW.idempotency_key = 'purchase:syrup-purchase-fixture'
				BEGIN SELECT RAISE(ABORT, 'FIXTURE_PURCHASE_FAILURE'); END`
		)
		.run();
	let receipt;
	try {
		const accepted = await Promise.all([buy(), buy()]);
		for (const response of accepted)
			assert.equal(response.status, 200, await response.clone().text());
		const receipts = await Promise.all(accepted.map((response) => response.json()));
		[receipt] = receipts;
		assert.deepEqual(receipts.map((r) => r.duplicate).sort(), [false, true]);
		assert.ok(
			receipts.every(
				(r) => r.pending_sync && r.mutasi_id === receipt.mutasi_id && r.stok_setelah === 100
			)
		);
		assert.equal(await purchaseLedger(), null);
		assert.equal(
			(await ingredient()).stok_saat_ini,
			0,
			'the failed cash write rolls back ingredients'
		);
		assert.equal(
			(await cashierPost(syrupSale)).status,
			200,
			'the coordinator already owns the replenished stock'
		);
	} finally {
		await db.prepare('DROP TRIGGER fail_purchase_projection').run();
	}
	assert.equal((await buy({ ...purchaseInput, jumlah: 200 })).status, 409);
	const replay = await buy();
	assert.equal(replay.status, 200, await replay.clone().text());
	const synced = await replay.json();
	assert.equal(synced.pending_sync, false);
	assert.equal(synced.mutasi_id, receipt.mutasi_id);
	assert.equal(synced.kas_id, receipt.kas_id);
	assert.equal((await purchaseLedger()).nominal, 5000);
	assert.equal((await ingredient()).biaya_per_satuan, 50);
	assert.equal((await ingredient()).stok_saat_ini, 50);
	assert.equal(
		await db
			.prepare('SELECT COUNT(*) AS n FROM bahan_mutasi WHERE cabang_id = ? AND operation_key = ?')
			.bind(branch, purchaseInput.operation_key)
			.first('n'),
		1
	);
	await ownerShift('PATCH', { id: trackedShift }, 'closed');
}
