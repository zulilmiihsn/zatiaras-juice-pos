import type { D1Database, DurableObjectStorage } from '@cloudflare/workers-types';
import type { BranchContext } from '../branchResolver';
import { DomainError } from '../domainError';
import { readStockPolicyForWrite, type StockPolicy } from '../stock/stockPolicy';
import { cancelStockReconciliation } from '../stock/stockReconciliation';
import {
	finalizeStockReconciliation,
	fingerprintReconciliationCounts
} from '../stock/stockReconciliationFinalize';
import {
	loadStockReconciliation,
	StockReconciliationError
} from '../stock/stockReconciliationModel';
import {
	KIOSK_INVENTORY_MODE,
	readKioskInventorySeed,
	seedKioskInventory,
	type KioskInventorySeed
} from './kioskInventory';
import {
	acknowledgeKioskProjectionTransaction,
	enqueueKioskProjection,
	KIOSK_RECONCILIATION_PENDING,
	readKioskProjectionStatus
} from './kioskProjectionQueue';
import { KIOSK_STOCK_POLICY } from './kioskStockPolicy';
import type { KioskStockReconciliationRequest } from './kioskStockReconciliationClient';

type Storage = Pick<DurableObjectStorage, 'get' | 'transaction'>;
export type ReconciliationCommand = KioskStockReconciliationRequest & { countsFingerprint: string };
type Outcome = { applied: true; revision: number } | { applied: false; message: string };
const resultKey = (jobId: string) => `inventory:reconciliation-result:${jobId}`;

function checkPending(jobId: string, pending: { jobId: string } | undefined) {
	if (pending && pending.jobId !== jobId)
		throw new DomainError(409, 'Rekonsiliasi stok lain sedang diproses.');
	return Boolean(pending);
}

export async function queueKioskStockReconciliation(
	storage: Storage,
	db: D1Database,
	branch: BranchContext,
	input: KioskStockReconciliationRequest,
	alarmAt?: number
) {
	const key = resultKey(input.jobId);
	const completed = await storage.get<Outcome>(key);
	if (
		completed?.applied ||
		checkPending(input.jobId, await storage.get(KIOSK_RECONCILIATION_PENDING))
	)
		return;
	const [job, seed] = await Promise.all([
		loadStockReconciliation(db, branch, input.jobId),
		readStockPolicyForWrite(db, branch)
	]);
	if (job.status !== 'ready' || job.expected_policy_revision !== input.expectedPolicyRevision)
		throw new DomainError(409, 'Hasil hitung stok belum siap atau revisinya berubah.');
	const command: ReconciliationCommand = {
		...input,
		countsFingerprint: fingerprintReconciliationCounts(job.items)
	};
	await storage.transaction(async (tx) => {
		if (
			(await tx.get<Outcome>(key))?.applied ||
			checkPending(input.jobId, await tx.get(KIOSK_RECONCILIATION_PENDING))
		)
			return;
		const [status, saved, mode] = await Promise.all([
			readKioskProjectionStatus(tx),
			tx.get<StockPolicy>(KIOSK_STOCK_POLICY),
			tx.get(KIOSK_INVENTORY_MODE)
		]);
		if (status.shift !== 'closed' || status.pending !== 0 || status.paused)
			throw new DomainError(
				409,
				'Tutup toko dan tunggu sinkronisasi selesai sebelum mengaktifkan stok.'
			);
		const current = saved ?? seed;
		if (
			current.mode !== 'ignored' ||
			mode !== current.mode ||
			current.revision !== input.expectedPolicyRevision ||
			seed.revision !== current.revision
		)
			throw new DomainError(
				409,
				'Revisi kebijakan stok belum sinkron. Muat ulang sebelum finalisasi.'
			);
		const commandKey = `inventory:reconciliation-command:${input.jobId}`;
		await tx.put(commandKey, command);
		await tx.put(KIOSK_STOCK_POLICY, current);
		const sequence = await enqueueKioskProjection(tx, 'stock-reconciled', commandKey, alarmAt);
		await tx.put(KIOSK_RECONCILIATION_PENDING, { jobId: input.jobId, sequence });
		await tx.delete(key);
	});
}

export async function kioskStockReconciliationResult(
	storage: Storage,
	db: D1Database,
	branch: BranchContext,
	input: KioskStockReconciliationRequest
) {
	const outcome = await storage.get<Outcome>(resultKey(input.jobId));
	if (!outcome)
		throw new DomainError(
			503,
			'Rekonsiliasi sedang diproses. Muat ulang status sebelum mencoba lagi.'
		);
	if (!outcome.applied) throw new DomainError(409, outcome.message);
	if (outcome.revision !== input.expectedPolicyRevision + 1)
		throw new DomainError(409, 'Revisi rekonsiliasi tidak cocok.');
	return loadStockReconciliation(db, branch, input.jobId);
}

async function projectReconciliation(
	db: D1Database,
	branch: BranchContext,
	command: ReconciliationCommand
) {
	const { jobId, expectedPolicyRevision, actor, now } = command;
	let job;
	try {
		job = await loadStockReconciliation(db, branch, jobId);
		if (job.status !== 'applied')
			job = await finalizeStockReconciliation(
				db,
				branch,
				jobId,
				expectedPolicyRevision,
				actor,
				now,
				command
			);
	} catch (cause) {
		if (!(cause instanceof StockReconciliationError)) throw cause;
		// A deterministic conflict can unlock the branch only after cancellation is committed.
		// If another projector already committed, cancellation loses and we finish that result.
		if (cause.status === 404) return { message: cause.message };
		try {
			await cancelStockReconciliation(db, branch, jobId, actor);
			return { message: `${cause.message} Buat rekonsiliasi baru.` };
		} catch (cancelError) {
			if (!(cancelError instanceof StockReconciliationError) || cancelError.status !== 409)
				throw cancelError;
			job = await loadStockReconciliation(db, branch, jobId);
		}
	}
	const policy = await readStockPolicyForWrite(db, branch);
	if (
		job.status !== 'applied' ||
		job.finalized_at !== now ||
		job.expected_policy_revision !== expectedPolicyRevision ||
		policy.mode !== 'tracked' ||
		policy.revision !== expectedPolicyRevision + 1 ||
		policy.reconciled_at !== now
	)
		throw new Error('Hasil rekonsiliasi pusat belum terverifikasi');
	const inventory = await readKioskInventorySeed(db, branch);
	if (inventory.mode !== 'tracked') throw new Error('Stok fisik pusat belum siap');
	return { policy, inventory };
}

export async function projectAndInstallKioskReconciliation(
	storage: Pick<Storage, 'transaction'>,
	db: D1Database,
	branch: BranchContext,
	command: ReconciliationCommand,
	sequence: number
) {
	const result = await projectReconciliation(db, branch, command);
	await storage.transaction(async (tx) => {
		const pending = await tx.get<{ jobId: string; sequence: number }>(KIOSK_RECONCILIATION_PENDING);
		if (pending?.jobId !== command.jobId || pending?.sequence !== sequence) {
			if (((await tx.get<number>('projection:ack')) ?? 0) >= sequence) return;
			throw new Error('Perintah rekonsiliasi koordinator tidak cocok');
		}
		let outcome: Outcome;
		if (result.policy && result.inventory) {
			await seedKioskInventory(tx, result.inventory satisfies KioskInventorySeed);
			await tx.put(KIOSK_STOCK_POLICY, result.policy);
			outcome = { applied: true, revision: result.policy.revision };
		} else {
			outcome = { applied: false, message: result.message };
		}
		await tx.put(resultKey(command.jobId), outcome);
		await tx.delete(KIOSK_RECONCILIATION_PENDING);
		if (!(await acknowledgeKioskProjectionTransaction(tx, sequence)))
			throw new Error('Konfirmasi rekonsiliasi tidak berurutan');
	});
}
