import assert from 'node:assert/strict';
import { interruptSaleProjection } from './ledger.mjs';

export async function verifyProjectionBacklog({ post, branch, profile, password, db }) {
	const device = await post(branch, 'device/enroll', profile);
	const token = device.token;
	const { sid } = await post(branch, 'device/login', {
		token,
		username: profile.username,
		password
	});
	const fields = { branch, token, sid };
	await post(branch, 'quota', 'write');
	const backlogShift = await post(branch, 'device/shift-open', {
		...fields,
		id: 'backlog',
		openingCash: 0,
		pin: '9876'
	});
	assert.equal(backlogShift.status, 'opened');
	const pendingSales = await Promise.all(
		Array.from({ length: 12 }, (_, i) =>
			post(branch, 'device/sale', {
				...fields,
				id: `backlog-${i}`,
				shiftId: backlogShift.shift.id,
				productId: 'juice',
				qty: 1,
				unitPrice: 10000,
				payment: 'tunai',
				cash: 10000
			})
		)
	);
	assert.ok(pendingSales.every((sale) => sale.status === 'recorded'));
	assert.equal(new Set(pendingSales.map((sale) => sale.orderNumber)).size, 12);
	assert.equal(
		(
			await post(branch, 'device/shift-close', {
				...fields,
				id: backlogShift.shift.id,
				pin: '9876'
			})
		).status,
		'closed'
	);
	assert.equal((await post(branch, 'project', null)).failed, true);
	await post(branch, 'quota', null);
	const countBacklog = () =>
		db
			.prepare('SELECT COUNT(*) AS n FROM buku_kas WHERE cabang_id=? AND id_sesi_toko=?')
			.bind(branch, backlogShift.shift.id)
			.first('n');
	const readSummary = () =>
		db
			.prepare(
				`SELECT SUM(jumlah_transaksi) AS sales, SUM(jumlah_item) AS items,
					 SUM(penjualan_kotor) AS gross, SUM(penjualan_tunai) AS cash
					 FROM ringkasan_penjualan_harian WHERE cabang_id=?`
			)
			.bind(branch)
			.first();
	const before = await readSummary();
	assert.equal(await countBacklog(), 0);
	assert.deepEqual(await post(branch, 'project-aged', null), { ok: true });
	assert.equal(await countBacklog(), 2);
	const verifyRetry = await interruptSaleProjection(db, branch, post);
	assert.equal(await countBacklog(), 3);
	for (const expected of [5, 8, 11, 12, 12]) {
		assert.deepEqual(await post(branch, 'project-aged', null), { ok: true });
		assert.equal(await countBacklog(), expected);
	}
	assert.equal(await post(branch, 'projection-peek', null), null);
	await verifyRetry();
	assert.deepEqual(await readSummary(), {
		sales: before.sales + 12,
		items: before.items + 12,
		gross: before.gross + 120000,
		cash: before.cash + 120000
	});
	console.log(`coordinated-shift: ${branch} retry after lost D1 acknowledgement verified`);
	return { fields };
}

export async function verifyCatalogRenewal({ db, branch, post }) {
	assert.equal(
		await db
			.prepare("SELECT stok FROM produk WHERE cabang_id=? AND id='juice'")
			.bind(branch)
			.first('stok'),
		4
	);
	await post(branch, 'fixture-catalog-retry-now', null);
	const expiring = new Date(Date.now() + 60 * 60 * 1000).toISOString();
	assert.equal(await post(branch, 'fixture-catalog', expiring), expiring);
	await post(branch, 'quota', 'read');
	assert.deepEqual(await post(branch, 'project', null), { ok: true });
	assert.equal(await post(branch, 'fixture-catalog', null), expiring);
	await post(branch, 'quota', null);
	assert.deepEqual(await post(branch, 'project', null), { ok: true });
	assert.equal(await post(branch, 'fixture-catalog', null), expiring, 'respect retry budget');
	await post(branch, 'fixture-catalog-retry-now', null);
	assert.deepEqual(await post(branch, 'project', null), { ok: true });
	assert.ok(
		Date.parse(await post(branch, 'fixture-catalog', null)) > Date.now() + 47 * 60 * 60 * 1000
	);
}
