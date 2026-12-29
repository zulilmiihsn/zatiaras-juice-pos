import assert from 'node:assert/strict';
import { acceptWebOrder, listWebOrdersForBranch } from '../../lib/server/webOrders/useCase';
import { checkWebOrderOptions, seedKioskOptions } from './webOrderOptions';
import { createKioskHarness } from './webOrderKioskHarness';
import { checkKioskContracts } from './webOrderKioskContracts';
import type { KioskCheckContext } from './webOrderKioskContext';

export async function runRealKioskAndContractChecks(ctx: KioskCheckContext) {
	const { db, env, platform, samarinda, session, concOther, fakeWeb, webOrder, acceptOptions } =
		ctx;

	// Only a confirmed web payment backed by this branch's sale clears the cashier warning.
	const confirmed = fakeWeb([
		webOrder('ZT-ABC234', { state: 'PREPARING' }),
		webOrder('ZT-NOS222', { state: 'CONFIRMED' }),
		webOrder('ZT-OTH333', { state: 'CONFIRMED', outletId: 'merah-delima' })
	]);
	const inbox = await listWebOrdersForBranch(platform, samarinda, {
		fetchImpl: confirmed.fetchImpl
	});
	assert.deepEqual(inbox.syncedOrderIds, ['ZT-ABC234']);
	const kioskHarnessState = createKioskHarness({ db, env, samarinda, session });
	const {
		seedRealKiosk,
		kioskRecord,
		kioskSaleKeys,
		kioskProjectionCount,
		kioskTotals,
		kioskCounter,
		kioskWebItem,
		kioskD1Count
	} = kioskHarnessState;

	const optionsKiosk = await seedRealKiosk();
	const verifyOptions = await seedKioskOptions(platform.env, optionsKiosk.map, optionsKiosk.now);
	await checkWebOrderOptions('ZT-KOP222', acceptOptions(optionsKiosk.routedPlatform));
	verifyOptions();

	// Kios aktif: dua kasir (actor berbeda) menerima ID sama bersamaan lewat acceptWebOrder.
	const realConc = await seedRealKiosk();
	const realConcWeb = fakeWeb([
		webOrder('ZT-KCC222', { uniqueCode: 22, payTotal: 15022, items: kioskWebItem(1) })
	]);
	const [realConc1, realConc2] = await Promise.all([
		acceptWebOrder(realConc.routedPlatform, samarinda, session, 'ZT-KCC222', {
			fetchImpl: realConcWeb.fetchImpl
		}),
		acceptWebOrder(realConc.routedPlatform, samarinda, concOther, 'ZT-KCC222', {
			fetchImpl: realConcWeb.fetchImpl
		})
	]);
	assert.deepEqual(
		[realConc1.idempotent, realConc2.idempotent].sort(),
		[false, true],
		'koordinator: satu recorded, satu replayed'
	);
	assert.equal(realConc1.nomor_harian, realConc2.nomor_harian);
	assert.ok(realConc1.nomor_harian && realConc1.nomor_harian > 0);
	assert.equal(kioskSaleKeys(realConc.map, 'ZT-KCC222'), 1);
	assert.equal(kioskRecord(realConc.map, 'ZT-KCC222')?.receipt.total_amount, 15000);
	assert.equal(kioskRecord(realConc.map, 'ZT-KCC222')?.orderNumber, realConc1.nomor_harian);
	assert.deepEqual(kioskTotals(realConc.map), {
		cashSales: 0,
		nonCashSales: 15000,
		saleCount: 1
	});
	assert.equal(kioskCounter(realConc.map, realConc.now), 1);
	assert.equal(kioskProjectionCount(realConc.map, 'ZT-KCC222'), 1, 'satu event proyeksi');
	assert.equal(await kioskD1Count('ZT-KCC222'), 0, 'belum terproyeksi: tidak ada baris D1 ganda');
	assert.equal(realConcWeb.orders.get('ZT-KCC222')?.state, 'PREPARING');
	assert.equal(realConcWeb.orders.get('ZT-KCC222')?.queueNumber, realConc1.nomor_harian);

	// Kios aktif: respons terima hilang sesudah commit koordinator, kasir mengulang ID sama.
	const realLost = await seedRealKiosk();
	const realLostWeb = fakeWeb([
		webOrder('ZT-LSK222', { uniqueCode: 55, payTotal: 15055, items: kioskWebItem(1) })
	]);
	const realLostFirst = await acceptWebOrder(
		realLost.routedPlatform,
		samarinda,
		session,
		'ZT-LSK222',
		{
			fetchImpl: async (input, init) =>
				init?.method === 'POST'
					? new Response(null, { status: 503 })
					: realLostWeb.fetchImpl(input, init)
		}
	);
	assert.equal(realLostFirst.idempotent, false);
	assert.equal(realLostFirst.webSynced, false);
	assert.ok(realLostFirst.nomor_harian && realLostFirst.nomor_harian > 0);
	assert.deepEqual(kioskTotals(realLost.map), {
		cashSales: 0,
		nonCashSales: 15000,
		saleCount: 1
	});
	const realLostRetry = await acceptWebOrder(
		realLost.routedPlatform,
		samarinda,
		concOther,
		'ZT-LSK222',
		{ fetchImpl: realLostWeb.fetchImpl }
	);
	assert.equal(realLostRetry.idempotent, true, 'inspect koordinator menemukan commit pertama');
	assert.equal(realLostRetry.nomor_harian, realLostFirst.nomor_harian);
	assert.equal(realLostRetry.webSynced, true);
	assert.equal(kioskSaleKeys(realLost.map, 'ZT-LSK222'), 1);
	assert.equal(kioskRecord(realLost.map, 'ZT-LSK222')?.receipt.total_amount, 15000);
	assert.deepEqual(kioskTotals(realLost.map), {
		cashSales: 0,
		nonCashSales: 15000,
		saleCount: 1
	});
	assert.equal(kioskCounter(realLost.map, realLost.now), 1);
	assert.equal(kioskProjectionCount(realLost.map, 'ZT-LSK222'), 1);
	assert.equal(await kioskD1Count('ZT-LSK222'), 0);
	assert.equal(realLostWeb.orders.get('ZT-LSK222')?.state, 'PREPARING');
	assert.equal(realLostWeb.orders.get('ZT-LSK222')?.queueNumber, realLostFirst.nomor_harian);

	// Kios aktif: dua ID berbeda bersamaan, masing-masing satu record koordinator.
	const realDif = await seedRealKiosk();
	const realDifWeb = fakeWeb([
		webOrder('ZT-KDF222', { uniqueCode: 22, payTotal: 15022, items: kioskWebItem(1) }),
		webOrder('ZT-KDF333', {
			uniqueCode: 33,
			total: 30000,
			payTotal: 30033,
			items: kioskWebItem(2)
		})
	]);
	const [realDif1, realDif2] = await Promise.all([
		acceptWebOrder(realDif.routedPlatform, samarinda, session, 'ZT-KDF222', {
			fetchImpl: realDifWeb.fetchImpl
		}),
		acceptWebOrder(realDif.routedPlatform, samarinda, concOther, 'ZT-KDF333', {
			fetchImpl: realDifWeb.fetchImpl
		})
	]);
	assert.equal(realDif1.idempotent, false);
	assert.equal(realDif2.idempotent, false);
	assert.ok(realDif1.nomor_harian && realDif2.nomor_harian);
	assert.notEqual(realDif1.nomor_harian, realDif2.nomor_harian);
	assert.deepEqual(
		[realDif1.nomor_harian, realDif2.nomor_harian].sort((a, b) => Number(a) - Number(b)),
		[1, 2]
	);
	assert.equal(kioskSaleKeys(realDif.map, 'ZT-KDF222'), 1);
	assert.equal(kioskSaleKeys(realDif.map, 'ZT-KDF333'), 1);
	assert.equal(kioskRecord(realDif.map, 'ZT-KDF222')?.receipt.total_amount, 15000);
	assert.equal(kioskRecord(realDif.map, 'ZT-KDF222')?.orderNumber, realDif1.nomor_harian);
	assert.equal(kioskRecord(realDif.map, 'ZT-KDF333')?.receipt.total_amount, 30000);
	assert.equal(kioskRecord(realDif.map, 'ZT-KDF333')?.orderNumber, realDif2.nomor_harian);
	assert.deepEqual(kioskTotals(realDif.map), {
		cashSales: 0,
		nonCashSales: 45000,
		saleCount: 2
	});
	assert.equal(kioskCounter(realDif.map, realDif.now), 2);
	assert.equal(kioskProjectionCount(realDif.map, 'ZT-KDF222'), 1);
	assert.equal(kioskProjectionCount(realDif.map, 'ZT-KDF333'), 1);
	assert.equal(await kioskD1Count('ZT-KDF222'), 0);
	assert.equal(await kioskD1Count('ZT-KDF333'), 0);
	assert.equal(realDifWeb.orders.get('ZT-KDF222')?.queueNumber, realDif1.nomor_harian);
	assert.equal(realDifWeb.orders.get('ZT-KDF333')?.queueNumber, realDif2.nomor_harian);
	await checkKioskContracts(ctx, kioskHarnessState);
}
