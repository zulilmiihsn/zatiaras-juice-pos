import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from '$lib/server/branchResolver';
import { loadStockPolicy, type StockPolicyActor } from '$lib/server/stock/stockPolicy';
import { roundFourDecimals } from '$lib/utils/ingredientCost';
import {
	type StockReconciliationStatus,
	type StockReconciliationJob,
	type StockReconciliationCountInput,
	MAX_COUNT_CHUNK,
	StockReconciliationError,
	requireOwner,
	computeInventoryFingerprint,
	loadInventorySnapshot,
	loadJobRow,
	loadItems,
	loadStockReconciliation,
	conflictFromDatabase
} from './stockReconciliationModel';

export async function createStockReconciliation(
	db: D1Database,
	branch: BranchContext,
	actor: StockPolicyActor,
	now: string
): Promise<StockReconciliationJob> {
	requireOwner(actor);
	const policy = await loadStockPolicy(db, branch);
	if (policy.mode !== 'ignored' || policy.revision < 1) {
		throw new StockReconciliationError(
			'Rekonsiliasi hanya dapat dibuat saat monitoring stok nonaktif',
			409
		);
	}

	const inventory = await loadInventorySnapshot(db, branch);
	const jobId = crypto.randomUUID();
	const fingerprint = computeInventoryFingerprint(inventory);
	const initialStatus: StockReconciliationStatus = inventory.length === 0 ? 'ready' : 'draft';
	const snapshotJson = JSON.stringify(inventory);
	try {
		await db.batch([
			db
				.prepare(
					`INSERT INTO stock_reconciliations (
						id, cabang_id, expected_policy_revision, status, inventory_fingerprint,
						created_by, created_at, finalized_at
					 ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`
				)
				.bind(jobId, branch, policy.revision, initialStatus, fingerprint, actor.userId, now),
			db
				.prepare(
					`INSERT INTO stock_reconciliation_items (
						job_id, cabang_id, entity_type, entity_id, inventory_marker, counted_quantity
					 )
					 SELECT ?, ?,
						json_extract(value, '$.entityType'),
						json_extract(value, '$.entityId'),
						json_extract(value, '$.marker'),
						NULL
					 FROM json_each(?)`
				)
				.bind(jobId, branch, snapshotJson),
			// No-op update invokes the database exact-set guard after all item rows exist.
			db
				.prepare(
					`UPDATE stock_reconciliations
					 SET inventory_fingerprint = inventory_fingerprint
					 WHERE cabang_id = ? AND id = ?`
				)
				.bind(branch, jobId)
		]);
	} catch (error) {
		conflictFromDatabase(error);
	}
	return loadStockReconciliation(db, branch, jobId);
}

function normalizeCount(input: StockReconciliationCountInput): number {
	if (
		(input.entityType !== 'produk' && input.entityType !== 'bahan') ||
		typeof input.entityId !== 'string' ||
		input.entityId.trim() === '' ||
		typeof input.countedQuantity !== 'number' ||
		!Number.isFinite(input.countedQuantity) ||
		input.countedQuantity < 0
	) {
		throw new StockReconciliationError('Jumlah hitung stok tidak valid', 400);
	}
	if (input.entityType === 'produk') {
		if (!Number.isInteger(input.countedQuantity)) {
			throw new StockReconciliationError('Jumlah produk harus bilangan bulat nonnegatif', 400);
		}
		return input.countedQuantity;
	}
	return roundFourDecimals(input.countedQuantity);
}

export async function updateStockReconciliationCounts(
	db: D1Database,
	branch: BranchContext,
	jobId: string,
	actor: StockPolicyActor,
	counts: StockReconciliationCountInput[]
): Promise<StockReconciliationJob> {
	requireOwner(actor);
	if (!Array.isArray(counts) || counts.length < 1 || counts.length > MAX_COUNT_CHUNK) {
		throw new StockReconciliationError(
			`Setiap chunk harus memuat 1 sampai ${MAX_COUNT_CHUNK} item`,
			400
		);
	}
	const job = await loadJobRow(db, branch, jobId);
	if (job.status !== 'draft' && job.status !== 'ready') {
		throw new StockReconciliationError('Job rekonsiliasi tidak dapat diubah lagi', 409);
	}

	const items = await loadItems(db, branch, jobId);
	const known = new Set(items.map((item) => `${item.entity_type}\u0000${item.entity_id}`));
	const seen = new Set<string>();
	const normalized = counts.map((input) => {
		const key = `${input.entityType}\u0000${input.entityId}`;
		if (seen.has(key)) {
			throw new StockReconciliationError('Item hitung stok tidak boleh duplikat', 400);
		}
		if (!known.has(key)) {
			throw new StockReconciliationError(
				'Item tidak termasuk snapshot rekonsiliasi cabang ini',
				400
			);
		}
		seen.add(key);
		return { ...input, countedQuantity: normalizeCount(input) };
	});
	const countsJson = JSON.stringify(normalized);

	try {
		await db.batch([
			db
				.prepare(
					`UPDATE stock_reconciliation_items
					 SET counted_quantity = (
						SELECT json_extract(value, '$.countedQuantity')
						FROM json_each(?)
						WHERE json_extract(value, '$.entityType') = stock_reconciliation_items.entity_type
							AND json_extract(value, '$.entityId') = stock_reconciliation_items.entity_id
					 )
					 WHERE cabang_id = ? AND job_id = ?
						AND EXISTS (
							SELECT 1 FROM json_each(?)
							WHERE json_extract(value, '$.entityType') = stock_reconciliation_items.entity_type
								AND json_extract(value, '$.entityId') = stock_reconciliation_items.entity_id
						)`
				)
				.bind(countsJson, branch, jobId, countsJson),
			db
				.prepare(
					`UPDATE stock_reconciliations
					 SET status = CASE
						WHEN NOT EXISTS (
							SELECT 1 FROM stock_reconciliation_items
							WHERE cabang_id = ? AND job_id = ? AND counted_quantity IS NULL
						) THEN 'ready' ELSE 'draft' END
					 WHERE cabang_id = ? AND id = ? AND status IN ('draft', 'ready')`
				)
				.bind(branch, jobId, branch, jobId)
		]);
	} catch (error) {
		conflictFromDatabase(error);
	}
	return loadStockReconciliation(db, branch, jobId);
}

export async function cancelStockReconciliation(
	db: D1Database,
	branch: BranchContext,
	jobId: string,
	actor: StockPolicyActor
): Promise<StockReconciliationJob> {
	requireOwner(actor);
	const job = await loadJobRow(db, branch, jobId);
	if (job.status === 'applied') {
		throw new StockReconciliationError('Job yang sudah diterapkan tidak dapat dibatalkan', 409);
	}
	if (job.status === 'cancelled') return { ...job, items: await loadItems(db, branch, jobId) };
	try {
		await db
			.prepare(
				`UPDATE stock_reconciliations
				 SET status = 'cancelled'
				 WHERE cabang_id = ? AND id = ? AND status IN ('draft', 'ready')`
			)
			.bind(branch, jobId)
			.run();
	} catch (error) {
		conflictFromDatabase(error);
	}
	const result = await loadStockReconciliation(db, branch, jobId);
	if (result.status !== 'cancelled') {
		throw new StockReconciliationError('Job rekonsiliasi berubah saat dibatalkan', 409);
	}
	return result;
}
