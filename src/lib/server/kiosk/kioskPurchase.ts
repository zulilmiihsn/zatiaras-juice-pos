import { createHash } from 'node:crypto';
import type { D1Database, DurableObjectStorage } from '@cloudflare/workers-types';
import type { BranchContext } from '../branchResolver';
import { DomainError } from '../domainError';
import {
	commitPreparedPurchase,
	parsePurchaseCommand,
	preparePurchase,
	readCommittedPurchase,
	type PurchaseActor,
	type PurchaseInput,
	type PreparedPurchase,
	type PurchaseInventoryProjection,
	type PurchaseResult
} from '../purchaseUseCase';
import { applyKioskIngredientMovement, KIOSK_INVENTORY_MODE } from './kioskInventory';
import { enqueueKioskProjection, KIOSK_RECONCILIATION_PENDING } from './kioskProjectionQueue';

export const OWNER_KIOSK_PURCHASE = '/owner/purchase';

type Storage = Pick<DurableObjectStorage, 'get' | 'transaction'>;

export interface KioskPurchaseRecord {
	plan: PreparedPurchase;
	balance: PurchaseInventoryProjection;
	sequence: number;
}

function purchaseReceipt(record: KioskPurchaseRecord, duplicate: boolean): PurchaseResult {
	const { plan, balance } = record;
	return {
		ok: true,
		duplicate,
		mutasi_id: plan.mutasiId,
		bahan_id: plan.bahanId,
		delta_jumlah: plan.delta,
		stok_setelah: balance.after,
		kas_id: plan.kasRow ? String(plan.kasRow.id) : null
	};
}

export async function recordKioskPurchase(
	storage: Storage,
	db: D1Database,
	branch: BranchContext,
	actor: PurchaseActor,
	input: PurchaseInput,
	alarmAt?: number
): Promise<{ receipt: PurchaseResult; sequence?: number }> {
	const command = parsePurchaseCommand(branch, input);
	const key =
		'inventory:purchase:' + createHash('sha256').update(command.operationKey).digest('hex');
	function replay(prior: KioskPurchaseRecord) {
		if (prior.plan.fingerprint !== command.fingerprint)
			throw new DomainError(
				409,
				'Kunci kulakan sudah digunakan untuk permintaan berbeda. Periksa riwayat kulakan.'
			);
		return { receipt: purchaseReceipt(prior, true), sequence: prior.sequence };
	}
	const alreadyJournaled = await storage.get<KioskPurchaseRecord>(key);
	if (alreadyJournaled) return replay(alreadyJournaled);
	// An intent committed before cutover already contributed to the seeded inventory.
	const central = await readCommittedPurchase(db, branch, command);
	if (central) return { receipt: central };
	const plan = await preparePurchase(db, branch, command, actor, true);
	return storage.transaction(async (tx) => {
		const prior = await tx.get<KioskPurchaseRecord>(key);
		if (prior) return replay(prior);
		const [mode, shift, openPolicy, reconciliation] = await Promise.all([
			tx.get(KIOSK_INVENTORY_MODE),
			tx.get('shift:active'),
			tx.get('shift:open-policy'),
			tx.get(KIOSK_RECONCILIATION_PENDING)
		]);
		if (shift === undefined || openPolicy === 'rolled-back')
			throw new DomainError(503, 'Koordinator stok cabang belum siap.');
		if (mode !== 'tracked' || reconciliation)
			throw new DomainError(
				409,
				'Mutasi stok manual dijeda. Selesaikan rekonsiliasi untuk mengaktifkan stok.'
			);
		const balance = await applyKioskIngredientMovement(tx, plan.bahanId, plan.delta);
		const sequence = await enqueueKioskProjection(tx, 'purchase-recorded', key, alarmAt);
		const record = { plan, balance, sequence };
		await tx.put(key, record);
		return { receipt: purchaseReceipt(record, false), sequence };
	});
}

export async function projectKioskPurchase(
	db: D1Database,
	platform: App.Platform,
	branch: BranchContext,
	event: KioskPurchaseRecord
) {
	const result = await commitPreparedPurchase(db, branch, platform, event.plan, event.balance);
	const expected = purchaseReceipt(event, false);
	if (
		result.mutasi_id !== expected.mutasi_id ||
		result.kas_id !== expected.kas_id ||
		result.bahan_id !== expected.bahan_id ||
		result.delta_jumlah !== expected.delta_jumlah ||
		result.stok_setelah !== expected.stok_setelah
	)
		throw new Error('Proyeksi kulakan pusat tidak cocok');
}
