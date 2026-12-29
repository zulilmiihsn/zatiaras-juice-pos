import assert from 'node:assert/strict';
import {
	loadStockPolicy,
	StockPolicyConflictError,
	writeStockPolicy
} from '../../lib/server/stock/stockPolicy';
import { GET, PUT } from '../../routes/api/pengaturan/stok/+server';
import { createStockReconciliation } from '../../lib/server/stock/stockReconciliation';
import { finalizeStockReconciliation } from '../../lib/server/stock/stockReconciliationFinalize';
import { db, samarinda, balikpapan, actor, event, expectStatus } from './stockPolicyFixture';

export async function checkStockPolicyRoutes() {
	assert.deepEqual(await loadStockPolicy(db, samarinda), {
		mode: 'tracked',
		revision: 0,
		disabled_at: null,
		reconciled_at: null,
		updated_at: null
	});
	assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM stock_policy').first<number>('n'), 0);
	const virtualNoOp = await writeStockPolicy(db, samarinda, {
		expectedRevision: 0,
		mode: 'tracked',
		actor,
		now: '2026-09-24T00:00:00.000Z'
	});
	assert.equal(virtualNoOp.changed, false);
	assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM stock_policy').first<number>('n'), 0);

	const raced = await Promise.allSettled([
		writeStockPolicy(db, samarinda, {
			expectedRevision: 0,
			mode: 'ignored',
			actor,
			now: '2026-09-24T01:00:00.000Z'
		}),
		writeStockPolicy(db, samarinda, {
			expectedRevision: 0,
			mode: 'ignored',
			actor,
			now: '2026-09-24T01:00:01.000Z'
		})
	]);
	assert.equal(raced.filter((result) => result.status === 'fulfilled').length, 1);
	assert.equal(raced.filter((result) => result.status === 'rejected').length, 1);
	const rejected = raced.find((result) => result.status === 'rejected');
	assert.ok(rejected && rejected.reason instanceof StockPolicyConflictError);

	const first = await loadStockPolicy(db, samarinda);
	assert.equal(first.mode, 'ignored');
	assert.equal(first.revision, 1);
	const transition = await db
		.prepare(
			'SELECT previous_mode, previous_revision, mode, revision, actor_user_id, actor_role FROM stock_policy_transitions WHERE cabang_id = ?'
		)
		.bind(samarinda)
		.first<{
			previous_mode: string;
			previous_revision: number;
			mode: string;
			revision: number;
			actor_user_id: string;
			actor_role: string;
		}>();
	assert.deepEqual(
		{ ...transition },
		{
			previous_mode: 'tracked',
			previous_revision: 0,
			mode: 'ignored',
			revision: 1,
			actor_user_id: 'owner-1',
			actor_role: 'pemilik'
		}
	);

	assert.deepEqual(await loadStockPolicy(db, balikpapan), {
		mode: 'tracked',
		revision: 0,
		disabled_at: null,
		reconciled_at: null,
		updated_at: null
	});
	await writeStockPolicy(db, balikpapan, {
		expectedRevision: 0,
		mode: 'ignored',
		actor,
		now: '2026-09-24T02:00:00.000Z'
	});
	assert.equal((await loadStockPolicy(db, samarinda)).updated_at, first.updated_at);
	const emptyJob = await createStockReconciliation(
		db,
		balikpapan,
		actor,
		'2026-09-24T02:15:00.000Z'
	);
	await finalizeStockReconciliation(
		db,
		balikpapan,
		emptyJob.id,
		1,
		actor,
		'2026-09-24T02:30:00.000Z'
	);
	const existingTracked = await writeStockPolicy(db, balikpapan, {
		expectedRevision: 2,
		mode: 'ignored',
		actor,
		now: '2026-09-24T02:45:00.000Z'
	});
	assert.equal(existingTracked.policy.revision, 3);
	assert.equal(existingTracked.policy.mode, 'ignored');

	const noOp = await writeStockPolicy(db, samarinda, {
		expectedRevision: 1,
		mode: 'ignored',
		actor,
		now: '2026-09-24T03:00:00.000Z'
	});
	assert.equal(noOp.changed, false);
	assert.equal(noOp.policy.updated_at, first.updated_at);
	assert.equal(
		await db
			.prepare('SELECT COUNT(*) AS n FROM stock_policy_transitions WHERE cabang_id = ?')
			.bind(samarinda)
			.first<number>('n'),
		1
	);
	await assert.rejects(
		writeStockPolicy(db, samarinda, {
			expectedRevision: 1,
			mode: 'tracked',
			actor,
			now: '2026-09-24T04:00:00.000Z'
		}),
		(error: { status?: number }) => error.status === 409
	);

	const getResponse = await GET(
		event(
			'GET',
			'kasir',
			'https://test.invalid/api/pengaturan/stok?branch=samarinda'
		) as unknown as Parameters<typeof GET>[0]
	);
	assert.equal(getResponse.status, 200);
	assert.equal(
		((await getResponse.json()) as { data: { can_manage_policy: boolean; mode: string } }).data
			.can_manage_policy,
		false
	);

	// Admin setara pemilik di server (F15b): lolos gerbang peran.
	const adminGet = await GET(event('GET', 'admin') as unknown as Parameters<typeof GET>[0]);
	assert.equal(adminGet.status, 200);
	await expectStatus(
		() =>
			GET(
				event(
					'GET',
					'kasir',
					'https://test.invalid/api/pengaturan/stok?branch=balikpapan'
				) as unknown as Parameters<typeof GET>[0]
			),
		403
	);
	await expectStatus(
		() =>
			GET(
				event(
					'GET',
					'kasir',
					'https://test.invalid/api/pengaturan/stok?extra=1'
				) as unknown as Parameters<typeof GET>[0]
			),
		400
	);

	for (const invalid of [
		{ branch: 'samarinda', expected_revision: 0, mode: 'invalid' },
		{ branch: 'samarinda', expected_revision: '0', mode: 'ignored' },
		{ branch: 'samarinda', expected_revision: 0, mode: 'ignored', extra: true }
	]) {
		await expectStatus(
			() =>
				PUT(event('PUT', 'pemilik', undefined, invalid) as unknown as Parameters<typeof PUT>[0]),
			400
		);
	}
	await expectStatus(
		() =>
			PUT(
				event('PUT', 'admin', undefined, {
					branch: 'samarinda',
					expected_revision: 1,
					mode: 'invalid'
				}) as unknown as Parameters<typeof PUT>[0]
			),
		// Lolos gerbang peran, lalu ditolak karena mode tidak valid (bukan 403).
		400
	);
	await expectStatus(
		() =>
			PUT(
				event('PUT', 'kasir', undefined, {
					branch: 'samarinda',
					expected_revision: 1,
					mode: 'ignored'
				}) as unknown as Parameters<typeof PUT>[0]
			),
		403
	);
	await expectStatus(
		() =>
			PUT(
				event('PUT', 'pemilik', undefined, {
					branch: 'balikpapan',
					expected_revision: 3,
					mode: 'ignored'
				}) as unknown as Parameters<typeof PUT>[0]
			),
		403
	);

	// Pemilik boleh mengelola kebijakan stok di cabang mana pun (tanpa gate pilot).
	const ownerGet = (await GET(
		event(
			'GET',
			'pemilik',
			'https://test.invalid/api/pengaturan/stok?branch=samarinda'
		) as unknown as Parameters<typeof GET>[0]
	)) as unknown as Response;
	assert.equal(
		((await ownerGet.json()) as { data: { can_manage_policy: boolean } }).data.can_manage_policy,
		true
	);
	const otherBranchGet = (await GET(
		event(
			'GET',
			'pemilik',
			'https://test.invalid/api/pengaturan/stok?branch=balikpapan',
			undefined,
			'balikpapan'
		) as unknown as Parameters<typeof GET>[0]
	)) as unknown as Response;
	assert.equal(
		((await otherBranchGet.json()) as { data: { can_manage_policy: boolean } }).data
			.can_manage_policy,
		true
	);

	await db
		.prepare('DELETE FROM stock_policy_transitions WHERE cabang_id = ?')
		.bind(samarinda)
		.run();
	await db.prepare('DELETE FROM stock_policy WHERE cabang_id = ?').bind(samarinda).run();
	const putResponse = await PUT(
		event(
			'PUT',
			'pemilik',
			undefined,
			{ branch: 'samarinda', expected_revision: 0, mode: 'ignored' },
			'samarinda',
			true
		) as unknown as Parameters<typeof PUT>[0]
	);
	assert.equal(putResponse.status, 200, 'realtime failure must not roll back policy');
	assert.equal((await loadStockPolicy(db, samarinda)).revision, 1);
	assert.equal(
		await db
			.prepare(
				"SELECT COUNT(*) AS n FROM audit_logs WHERE cabang_id = ? AND entity_type = 'stock_policy'"
			)
			.bind(samarinda)
			.first<number>('n'),
		1
	);
}
