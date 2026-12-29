import assert from 'node:assert/strict';
import { branchContext } from '../lib/server/branchResolver';
import { loadStockPolicy, writeStockPolicy } from '../lib/server/stock/stockPolicy';
import { projectKioskStockPolicy } from '../lib/server/kiosk/kioskStockPolicy';
import { createTestD1 } from './helpers/testD1';
import { checkStockPolicyRoutes } from './helpers/stockPolicyRouteChecks';
import { checkStockPolicyCheckout } from './helpers/stockPolicyCheckoutChecks';
import { checkStockPolicyVoidAndRace } from './helpers/stockPolicyVoidChecks';
import { db, close, balikpapan, actor } from './helpers/stockPolicyFixture';

try {
	await checkStockPolicyRoutes();

	const useSharedWorkerd = process.argv.includes('--d1');
	const checkoutHarness = useSharedWorkerd
		? { db, close: async () => undefined }
		: await createTestD1(false);
	try {
		const checkoutDb = checkoutHarness.db;
		const stockPolicyCheckoutState = await checkStockPolicyCheckout(checkoutDb, useSharedWorkerd);
		await checkStockPolicyVoidAndRace(checkoutDb, stockPolicyCheckoutState);
	} finally {
		await checkoutHarness.close();
	}

	const berau = branchContext('berau');
	const disable = {
		expectedRevision: 0,
		mode: 'ignored',
		actor,
		now: '2026-10-01T00:00:00.000Z'
	} as const;
	await db.prepare('INSERT INTO kiosk_shift_cutover (cabang_id) VALUES (?)').bind(berau).run();
	await assert.rejects(() => writeStockPolicy(db, berau, disable), /KIOS_INVENTORY_FENCED/);
	const permits = () =>
		db.prepare('SELECT COUNT(*) AS n FROM kiosk_stock_policy_projection_permit').first('n');
	const unchangedBalikpapan = await loadStockPolicy(db, balikpapan);
	await db
		.prepare(
			`CREATE TRIGGER fail_policy_projection BEFORE INSERT ON stock_policy
		WHEN NEW.cabang_id = 'berau' BEGIN SELECT RAISE(ABORT, 'FIXTURE_PROJECTION_FAILURE'); END`
		)
		.run();
	await assert.rejects(
		() => projectKioskStockPolicy(db, berau, disable),
		/FIXTURE_PROJECTION_FAILURE/
	);
	assert.equal(await permits(), 0);
	assert.equal((await loadStockPolicy(db, berau)).revision, 0);
	await db.prepare('DROP TRIGGER fail_policy_projection').run();
	await projectKioskStockPolicy(db, berau, disable);
	await projectKioskStockPolicy(db, berau, disable);
	assert.equal(await permits(), 0);
	assert.equal((await loadStockPolicy(db, berau)).revision, 1);
	assert.equal((await loadStockPolicy(db, berau)).mode, 'ignored');
	assert.deepEqual(await loadStockPolicy(db, balikpapan), unchangedBalikpapan);
	await assert.rejects(
		() =>
			projectKioskStockPolicy(db, berau, {
				...disable,
				actor: { ...actor, userId: 'different-owner' }
			}),
		/Proyeksi kebijakan stok tidak cocok/
	);
	assert.equal(await permits(), 0);

	console.log('stock-policy-tests: policy, CAS, isolation, API validation, audit/realtime passed');
} finally {
	await close();
}
