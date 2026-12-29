import { createHash } from 'node:crypto';
import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from '$lib/server/branchResolver';
import { loadStockPolicy, type StockPolicyActor } from '$lib/server/stock/stockPolicy';
import {
	type StockReconciliationItem,
	type StockReconciliationJob,
	type InventoryRow,
	type JobRow,
	StockReconciliationError,
	requireOwner,
	computeInventoryFingerprint,
	loadInventorySnapshot,
	loadJobRow,
	loadItems,
	loadStockReconciliation,
	conflictFromDatabase
} from './stockReconciliationModel';

function assertCurrentSnapshot(job: JobRow, current: InventoryRow[]): void {
	if (computeInventoryFingerprint(current) !== job.inventory_fingerprint) {
		throw new StockReconciliationError(
			'Daftar inventaris berubah sejak rekonsiliasi dibuat. Batalkan lalu buat job baru.',
			409
		);
	}
}

function serializeCounts(items: StockReconciliationItem[]) {
	return JSON.stringify(
		items.map(({ entity_type, entity_id, counted_quantity }) => [
			entity_type,
			entity_id,
			counted_quantity
		])
	);
}

export function fingerprintReconciliationCounts(items: StockReconciliationItem[]) {
	return createHash('sha256').update(serializeCounts(items)).digest('hex');
}

export async function finalizeStockReconciliation(
	db: D1Database,
	branch: BranchContext,
	jobId: string,
	expectedPolicyRevision: number,
	actor: StockPolicyActor,
	now: string,
	coordinated?: { countsFingerprint: string }
): Promise<StockReconciliationJob> {
	requireOwner(actor);
	const job = await loadJobRow(db, branch, jobId);
	if (job.status !== 'ready') {
		throw new StockReconciliationError('Semua item wajib dihitung sebelum finalisasi', 409);
	}
	if (expectedPolicyRevision !== job.expected_policy_revision) {
		throw new StockReconciliationError(
			'Revisi kebijakan stok berubah. Muat ulang lalu coba lagi.',
			409
		);
	}
	const policy = await loadStockPolicy(db, branch);
	if (policy.mode !== 'ignored' || policy.revision !== job.expected_policy_revision) {
		throw new StockReconciliationError(
			'Kebijakan stok berubah sejak rekonsiliasi dibuat. Muat ulang lalu coba lagi.',
			409
		);
	}

	const [items, current] = await Promise.all([
		loadItems(db, branch, jobId),
		loadInventorySnapshot(db, branch)
	]);
	if (items.some((item) => item.counted_quantity === null)) {
		throw new StockReconciliationError('Semua item wajib dihitung sebelum finalisasi', 409);
	}
	assertCurrentSnapshot(job, current);
	if (coordinated && fingerprintReconciliationCounts(items) !== coordinated.countsFingerprint)
		throw new StockReconciliationError(
			'Hasil hitung stok berubah. Muat ulang sebelum finalisasi.',
			409
		);
	const currentByKey = new Map(
		current.map((item) => [`${item.entityType}\u0000${item.entityId}`, item] as const)
	);

	const mutationStatements: ReturnType<D1Database['prepare']>[] = [];
	for (const item of items) {
		const currentItem = currentByKey.get(`${item.entity_type}\u0000${item.entity_id}`);
		if (!currentItem || item.counted_quantity === null) {
			throw new StockReconciliationError('Snapshot inventaris tidak lagi lengkap', 409);
		}
		const target = item.counted_quantity;
		const delta = target - currentItem.quantity;
		if (delta === 0) continue;
		if (item.entity_type === 'produk') {
			mutationStatements.push(
				db
					.prepare(
						`INSERT INTO produk_mutasi (
							id, cabang_id, produk_id, delta_jumlah, stok_setelah, sumber,
							referensi_id, dibuat_oleh, created_at
						 ) VALUES (?, ?, ?, ?, ?, 'reconciliation', ?, ?, ?)`
					)
					.bind(
						crypto.randomUUID(),
						branch,
						item.entity_id,
						delta,
						target,
						jobId,
						actor.userId,
						now
					)
			);
		} else {
			mutationStatements.push(
				db
					.prepare(
						`INSERT INTO bahan_mutasi (
							id, cabang_id, bahan_id, delta_jumlah, stok_setelah, sumber,
							referensi_id, catatan, dibuat_oleh, created_at
						 ) VALUES (?, ?, ?, ?, ?, 'reconciliation', ?, ?, ?, ?)`
					)
					.bind(
						crypto.randomUUID(),
						branch,
						item.entity_id,
						delta,
						target,
						jobId,
						`Rekonsiliasi stok ${jobId}`.slice(0, 160),
						actor.userId,
						now
					)
			);
		}
	}

	const permits = [
		'kiosk_inventory_projection_permit',
		'kiosk_stock_policy_projection_permit'
	] as const;
	try {
		await db.batch([
			...(coordinated
				? permits.map((table) =>
						db.prepare(`INSERT INTO ${table} (cabang_id) VALUES (?)`).bind(branch)
					)
				: []),
			db
				.prepare(
					`UPDATE stock_reconciliations
					 SET status = 'applied', finalized_at = ?
					 WHERE cabang_id = ? AND id = ? AND status = 'ready'
						AND expected_policy_revision = ? AND inventory_fingerprint = ?
						AND NOT EXISTS (
							SELECT 1 FROM stock_reconciliation_items i
							WHERE i.cabang_id = ? AND i.job_id = ? AND NOT EXISTS (
								SELECT 1 FROM json_each(?) expected
								WHERE json_extract(expected.value, '$[0]') = i.entity_type
								AND json_extract(expected.value, '$[1]') = i.entity_id
								AND json_extract(expected.value, '$[2]') IS i.counted_quantity
							)
						)`
				)
				.bind(
					now,
					branch,
					jobId,
					expectedPolicyRevision,
					job.inventory_fingerprint,
					branch,
					jobId,
					serializeCounts(items)
				),
			...mutationStatements,
			db
				.prepare(
					`UPDATE stock_policy
					 SET mode = 'tracked', revision = revision + 1, disabled_at = NULL,
						reconciled_at = ?, updated_at = ?, updated_by = ?, updated_by_role = ?,
						reconciliation_job_id = ?
					 WHERE cabang_id = ? AND mode = 'ignored' AND revision = ?`
				)
				.bind(now, now, actor.userId, actor.role, jobId, branch, expectedPolicyRevision),
			...(coordinated
				? permits.map((table) =>
						db.prepare(`DELETE FROM ${table} WHERE cabang_id = ?`).bind(branch)
					)
				: [])
		]);
	} catch (error) {
		conflictFromDatabase(error);
	}
	return loadStockReconciliation(db, branch, jobId);
}
