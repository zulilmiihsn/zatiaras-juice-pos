import type { BranchContext } from '$lib/server/branchResolver';
import { auditDataChange, getRawDb, publish } from '$lib/server/dataApiHelpers';
import type { StockPolicyActor } from '$lib/server/stock/stockPolicy';
import { hasKioskFence } from '../kiosk/kioskFence';
import { requestKioskStockReconciliation } from '../kiosk/kioskStockReconciliationClient';
import {
	type StockReconciliationJob,
	type StockReconciliationCountInput,
	type JobRow,
	loadItems
} from './stockReconciliationModel';
import {
	createStockReconciliation,
	updateStockReconciliationCounts,
	cancelStockReconciliation
} from './stockReconciliation';
import { finalizeStockReconciliation } from './stockReconciliationFinalize';

type Session = NonNullable<App.Locals['authSession']>;

function actorFromSession(session: Session): StockPolicyActor {
	return { userId: session.userId, role: session.role };
}

export async function createBranchStockReconciliation(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: Session,
	now: string
): Promise<StockReconciliationJob> {
	const db = getRawDb(platform, branch);
	const job = await createStockReconciliation(db, branch, actorFromSession(session), now);
	await auditDataChange(db, branch, session, 'stock_reconciliation', 'insert', job.id, {
		status: job.status,
		expected_policy_revision: job.expected_policy_revision,
		item_count: job.items.length
	});
	return job;
}

export async function updateBranchStockReconciliationCounts(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: Session,
	jobId: string,
	counts: StockReconciliationCountInput[]
): Promise<StockReconciliationJob> {
	const db = getRawDb(platform, branch);
	const job = await updateStockReconciliationCounts(
		db,
		branch,
		jobId,
		actorFromSession(session),
		counts
	);
	await auditDataChange(db, branch, session, 'stock_reconciliation', 'update_counts', job.id, {
		status: job.status,
		count: counts.length
	});
	return job;
}

export async function finalizeBranchStockReconciliation(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: Session,
	jobId: string,
	expectedPolicyRevision: number,
	now: string
): Promise<StockReconciliationJob> {
	const db = getRawDb(platform, branch);
	const actor = actorFromSession(session);
	const coordinated = await hasKioskFence(db, branch);
	const job = coordinated
		? await requestKioskStockReconciliation(platform, branch, {
				jobId,
				expectedPolicyRevision,
				actor,
				now
			})
		: await finalizeStockReconciliation(db, branch, jobId, expectedPolicyRevision, actor, now);
	await Promise.all([
		publish(platform, branch, 'stock_policy', 'update', { key: branch }),
		publish(platform, branch, 'produk', 'update', { id: job.id }),
		publish(platform, branch, 'bahan', 'update', { id: job.id }),
		// The coordinated batch already records the actor and job in the policy transition.
		coordinated
			? undefined
			: auditDataChange(db, branch, session, 'stock_reconciliation', 'finalize', job.id, {
					status: job.status,
					expected_policy_revision: expectedPolicyRevision
				})
	]);
	return job;
}

export async function loadBranchActiveReconciliation(
	platform: App.Platform | undefined,
	branch: BranchContext
): Promise<StockReconciliationJob | null> {
	const db = getRawDb(platform, branch);
	const row = await db
		.prepare(
			`SELECT id, cabang_id, expected_policy_revision, status, inventory_fingerprint,
				created_by, created_at, finalized_at
			 FROM stock_reconciliations
			 WHERE cabang_id = ? AND status IN ('draft', 'ready')
			 ORDER BY created_at DESC
			 LIMIT 1`
		)
		.bind(branch)
		.first<JobRow>();
	if (!row) return null;
	const items = await loadItems(db, branch, row.id);
	return { ...row, items };
}

export async function cancelBranchStockReconciliation(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: Session,
	jobId: string
): Promise<StockReconciliationJob> {
	const db = getRawDb(platform, branch);
	const job = await cancelStockReconciliation(db, branch, jobId, actorFromSession(session));
	await auditDataChange(db, branch, session, 'stock_reconciliation', 'cancel', job.id, {
		status: job.status
	});
	return job;
}
