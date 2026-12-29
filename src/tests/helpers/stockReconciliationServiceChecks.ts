import assert from 'node:assert/strict';
import type { D1Database } from '@cloudflare/workers-types';
import { loadStockPolicy, writeStockPolicy } from '../../lib/server/stock/stockPolicy';
import {
	cancelStockReconciliation,
	createStockReconciliation,
	updateStockReconciliationCounts
} from '../../lib/server/stock/stockReconciliation';
import { finalizeStockReconciliation } from '../../lib/server/stock/stockReconciliationFinalize';
import { loadStockReconciliation } from '../../lib/server/stock/stockReconciliationModel';
import {
	db,
	samarinda,
	balikpapan,
	owner,
	expectReconciliationStatus,
	countInputs
} from './stockReconciliationFixture';

export async function checkStockReconciliationService() {
	await db.batch([
		db.prepare(
			`INSERT INTO produk (
				id, cabang_id, nama, harga, stok, lacak_stok, is_active, updated_at
			 ) VALUES
				('p-tracked', 'samarinda', 'Tracked', 1000, 5, 1, 1, '2026-09-24T00:00:00.000Z'),
				('p-inactive', 'samarinda', 'Inactive tracked', 1000, 2, 1, 0, '2026-09-24T00:00:01.000Z'),
				('p-untracked', 'samarinda', 'Untracked', 1000, 9, 0, 1, '2026-09-24T00:00:02.000Z'),
				('p-route', 'balikpapan', 'Route product', 1000, 1, 1, 1, '2026-09-24T00:00:03.000Z')`
		),
		db.prepare(
			`INSERT INTO bahan (
				id, cabang_id, nama, satuan, stok_saat_ini, is_active, updated_at
			 ) VALUES
				('b-active', 'samarinda', 'Active', 'gram', 10.1234, 1, '2026-09-24T00:01:00.000Z'),
				('b-zero-delta', 'samarinda', 'Zero delta', 'ml', 4.5, 1, '2026-09-24T00:01:01.000Z'),
				('b-inactive', 'samarinda', 'Inactive', 'gram', 8, 0, '2026-09-24T00:01:02.000Z')`
		)
	]);

	await expectReconciliationStatus(
		() => createStockReconciliation(db, samarinda, owner, '2026-09-24T01:00:00.000Z'),
		409
	);
	await writeStockPolicy(db, samarinda, {
		expectedRevision: 0,
		mode: 'ignored',
		actor: owner,
		now: '2026-09-24T01:01:00.000Z'
	});
	await writeStockPolicy(db, balikpapan, {
		expectedRevision: 0,
		mode: 'ignored',
		actor: owner,
		now: '2026-09-24T01:02:00.000Z'
	});

	const firstJob = await createStockReconciliation(
		db,
		samarinda,
		owner,
		'2026-09-24T02:00:00.000Z'
	);
	assert.equal(firstJob.status, 'draft');
	assert.deepEqual(
		firstJob.items.map((item) => `${item.entity_type}:${item.entity_id}`),
		['bahan:b-active', 'bahan:b-zero-delta', 'produk:p-inactive', 'produk:p-tracked'],
		'snapshot includes all tracked products and all active ingredients only'
	);
	assert.ok(firstJob.inventory_fingerprint.match(/^[a-f0-9]{64}$/));
	await expectReconciliationStatus(
		() => createStockReconciliation(db, samarinda, owner, '2026-09-24T02:01:00.000Z'),
		409
	);
	await expectReconciliationStatus(() => loadStockReconciliation(db, balikpapan, firstJob.id), 404);

	for (const invalid of [
		[{ entityType: 'produk' as const, entityId: 'p-tracked', countedQuantity: 1.5 }],
		[{ entityType: 'bahan' as const, entityId: 'b-active', countedQuantity: -1 }],
		[
			{
				entityType: 'bahan' as const,
				entityId: 'b-active',
				countedQuantity: Number.POSITIVE_INFINITY
			}
		],
		[{ entityType: 'produk' as const, entityId: 'missing', countedQuantity: 1 }],
		[
			{ entityType: 'produk' as const, entityId: 'p-tracked', countedQuantity: 1 },
			{ entityType: 'produk' as const, entityId: 'p-tracked', countedQuantity: 2 }
		]
	]) {
		await expectReconciliationStatus(
			() => updateStockReconciliationCounts(db, samarinda, firstJob.id, owner, invalid),
			400
		);
	}

	await updateStockReconciliationCounts(db, samarinda, firstJob.id, owner, [
		{ entityType: 'produk', entityId: 'p-tracked', countedQuantity: 7 }
	]);
	await expectReconciliationStatus(
		() =>
			finalizeStockReconciliation(db, samarinda, firstJob.id, 1, owner, '2026-09-24T03:00:00.000Z'),
		409
	);
	assert.equal((await loadStockPolicy(db, samarinda)).mode, 'ignored');
	assert.equal(
		await db.prepare("SELECT stok FROM produk WHERE id = 'p-tracked'").first<number>('stok'),
		5
	);

	const readyFirst = await updateStockReconciliationCounts(
		db,
		samarinda,
		firstJob.id,
		owner,
		countInputs(
			firstJob.items.filter((item) => item.entity_id !== 'p-tracked'),
			{
				'bahan:b-active': 8.125,
				'bahan:b-zero-delta': 4.5,
				'produk:p-inactive': 2
			}
		)
	);
	assert.equal(readyFirst.status, 'ready');
	assert.equal(
		readyFirst.items.find((item) => item.entity_id === 'b-active')?.counted_quantity,
		8.125,
		'bahan count is normalized to four decimals'
	);

	const countsRaceDb = {
		prepare: db.prepare.bind(db),
		async batch(statements: Parameters<D1Database['batch']>[0]) {
			await db
				.prepare(
					`UPDATE stock_reconciliation_items SET counted_quantity = counted_quantity + 1
				WHERE cabang_id = ? AND job_id = ? AND entity_type = 'produk' AND entity_id = 'p-tracked'`
				)
				.bind(samarinda, firstJob.id)
				.run();
			return db.batch(statements);
		}
	} as D1Database;
	await expectReconciliationStatus(
		() =>
			finalizeStockReconciliation(
				countsRaceDb,
				samarinda,
				firstJob.id,
				1,
				owner,
				'2026-09-24T03:00:00.000Z'
			),
		409
	);
	assert.equal((await loadStockReconciliation(db, samarinda, firstJob.id)).status, 'ready');
	assert.equal((await loadStockPolicy(db, samarinda)).mode, 'ignored');

	let raced = false;
	const raceDb = {
		prepare: db.prepare.bind(db),
		async batch(statements: Parameters<D1Database['batch']>[0]) {
			if (!raced) {
				raced = true;
				await db
					.prepare(
						"UPDATE produk SET updated_at = '2026-09-24T03:01:00.000Z' WHERE cabang_id = 'samarinda' AND id = 'p-tracked'"
					)
					.run();
			}
			return db.batch(statements);
		}
	} as D1Database;
	await expectReconciliationStatus(
		() =>
			finalizeStockReconciliation(
				raceDb,
				samarinda,
				firstJob.id,
				1,
				owner,
				'2026-09-24T03:02:00.000Z'
			),
		409
	);
	assert.equal((await loadStockReconciliation(db, samarinda, firstJob.id)).status, 'ready');
	assert.equal((await loadStockPolicy(db, samarinda)).mode, 'ignored');
	assert.equal(
		await db
			.prepare('SELECT COUNT(*) AS n FROM produk_mutasi WHERE cabang_id = ? AND referensi_id = ?')
			.bind(samarinda, firstJob.id)
			.first<number>('n'),
		0,
		'fingerprint race rolls back every finalization statement'
	);

	const cancelled = await cancelStockReconciliation(db, samarinda, firstJob.id, owner);
	assert.equal(cancelled.status, 'cancelled');
	assert.equal(
		(await cancelStockReconciliation(db, samarinda, firstJob.id, owner)).status,
		'cancelled'
	);

	const staleJob = await createStockReconciliation(
		db,
		samarinda,
		owner,
		'2026-09-24T04:00:00.000Z'
	);
	await updateStockReconciliationCounts(
		db,
		samarinda,
		staleJob.id,
		owner,
		countInputs(staleJob.items, {
			'bahan:b-active': 8.125,
			'bahan:b-zero-delta': 4.5,
			'produk:p-inactive': 2,
			'produk:p-tracked': 7
		})
	);
	await expectReconciliationStatus(
		() =>
			finalizeStockReconciliation(db, samarinda, staleJob.id, 2, owner, '2026-09-24T04:02:00.000Z'),
		409
	);
	await cancelStockReconciliation(db, samarinda, staleJob.id, owner);

	const validJob = await createStockReconciliation(
		db,
		samarinda,
		owner,
		'2026-09-24T05:00:00.000Z'
	);
	await updateStockReconciliationCounts(
		db,
		samarinda,
		validJob.id,
		owner,
		countInputs(validJob.items, {
			'bahan:b-active': 8.125,
			'bahan:b-zero-delta': 4.5,
			'produk:p-inactive': 2,
			'produk:p-tracked': 7
		})
	);
	const applied = await finalizeStockReconciliation(
		db,
		samarinda,
		validJob.id,
		1,
		owner,
		'2026-09-24T05:01:00.000Z'
	);
	assert.equal(applied.status, 'applied');
	assert.equal(applied.finalized_at, '2026-09-24T05:01:00.000Z');
	assert.equal(
		await db.prepare("SELECT stok FROM produk WHERE id = 'p-tracked'").first<number>('stok'),
		7
	);
	assert.equal(
		await db
			.prepare("SELECT stok_saat_ini FROM bahan WHERE id = 'b-active'")
			.first<number>('stok_saat_ini'),
		8.125
	);
	const appliedPolicy = await loadStockPolicy(db, samarinda);
	assert.equal(appliedPolicy.mode, 'tracked');
	assert.equal(appliedPolicy.revision, 2);
	assert.equal(appliedPolicy.reconciled_at, '2026-09-24T05:01:00.000Z');
	const appliedTransition = await db
		.prepare(
			`SELECT actor_user_id, actor_role, reconciliation_job_id
			 FROM stock_policy_transitions WHERE cabang_id = ? AND revision = 2`
		)
		.bind(samarinda)
		.first<{ actor_user_id: string; actor_role: string; reconciliation_job_id: string }>();
	assert.deepEqual(
		{ ...appliedTransition },
		{
			actor_user_id: owner.userId,
			actor_role: owner.role,
			reconciliation_job_id: validJob.id
		}
	);
	assert.equal(
		await db
			.prepare(
				"SELECT COUNT(*) AS n FROM produk_mutasi WHERE cabang_id = ? AND referensi_id = ? AND sumber = 'reconciliation'"
			)
			.bind(samarinda, validJob.id)
			.first<number>('n'),
		1
	);
	assert.equal(
		await db
			.prepare(
				"SELECT COUNT(*) AS n FROM bahan_mutasi WHERE cabang_id = ? AND referensi_id = ? AND sumber = 'reconciliation'"
			)
			.bind(samarinda, validJob.id)
			.first<number>('n'),
		1
	);
	assert.equal(
		await db
			.prepare(
				`SELECT COUNT(*) AS n FROM produk_mutasi
				 WHERE cabang_id = ? AND referensi_id = ? AND produk_id = 'p-inactive'`
			)
			.bind(samarinda, validJob.id)
			.first<number>('n'),
		0
	);
	assert.equal(
		await db
			.prepare(
				`SELECT COUNT(*) AS n FROM bahan_mutasi
				 WHERE cabang_id = ? AND referensi_id = ? AND bahan_id = 'b-zero-delta'`
			)
			.bind(samarinda, validJob.id)
			.first<number>('n'),
		0
	);
	await expectReconciliationStatus(
		() => cancelStockReconciliation(db, samarinda, validJob.id, owner),
		409
	);
}
