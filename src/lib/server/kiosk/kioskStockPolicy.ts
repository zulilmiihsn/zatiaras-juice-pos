import type { D1Database, DurableObjectStorage } from '@cloudflare/workers-types';
import type { BranchContext } from '../branchResolver';
import { DomainError } from '../domainError';
import {
	planStockPolicyChange,
	readStockPolicyForWrite,
	stockPolicyDisableStatement,
	type StockPolicy,
	type StockPolicyWrite
} from '../stock/stockPolicy';
import { KIOSK_INVENTORY_MODE } from './kioskInventory';
import { enqueueKioskProjection, KIOSK_RECONCILIATION_PENDING } from './kioskProjectionQueue';

export const KIOSK_STOCK_POLICY = 'inventory:stock-policy';
export const OWNER_KIOSK_STOCK_POLICY = '/owner/stock-policy';

type Storage = Pick<DurableObjectStorage, 'get' | 'transaction'>;

export async function manageKioskStockPolicy(
	storage: Storage,
	db: D1Database,
	branch: BranchContext,
	input?: StockPolicyWrite,
	alarmAt?: number
): Promise<{ policy: StockPolicy; changed: boolean }> {
	// Old coordinators have the inventory mode but not policy metadata. Bootstrap only before
	// the first coordinated change, and verify the mode in the transaction that claims authority.
	const seed = (await storage.get<StockPolicy>(KIOSK_STOCK_POLICY))
		? undefined
		: await readStockPolicyForWrite(db, branch);
	if (input?.mode === 'ignored') {
		// Do not accept a change that the installed D1 schema cannot project.
		await db
			.prepare('SELECT cabang_id FROM kiosk_stock_policy_projection_permit WHERE cabang_id = ?')
			.bind(branch)
			.first();
	}
	return storage.transaction(async (tx) => {
		const [current, mode, shift, openPolicy] = await Promise.all([
			tx.get<StockPolicy>(KIOSK_STOCK_POLICY).then((policy) => policy ?? seed),
			tx.get(KIOSK_INVENTORY_MODE),
			tx.get('shift:active'),
			tx.get('shift:open-policy')
		]);
		if (!current || current.mode !== mode || shift === undefined || openPolicy === 'rolled-back')
			throw new DomainError(503, 'Koordinator belum dapat mengonfirmasi kebijakan stok.');
		if (!input) return { policy: current, changed: false };
		if (await tx.get(KIOSK_RECONCILIATION_PENDING))
			throw new DomainError(409, 'Rekonsiliasi stok sedang diproses.');
		// A retry after a lost response may observe the exact transition already recorded.
		if (
			mode === 'ignored' &&
			input.mode === mode &&
			current.revision === input.expectedRevision + 1
		)
			return { policy: current, changed: false };
		const next = planStockPolicyChange(current, input);
		if (next === current) return { policy: current, changed: false };
		const key = `inventory:policy-change:${next.revision}`;
		await tx.put(KIOSK_STOCK_POLICY, next);
		await tx.put(KIOSK_INVENTORY_MODE, next.mode);
		await tx.put(key, input);
		await enqueueKioskProjection(tx, 'stock-policy-disabled', key, alarmAt);
		return { policy: next, changed: true };
	});
}

export async function projectKioskStockPolicy(
	db: D1Database,
	branch: BranchContext,
	input: StockPolicyWrite
) {
	await db.batch([
		db
			.prepare('INSERT INTO kiosk_stock_policy_projection_permit (cabang_id) VALUES (?)')
			.bind(branch),
		stockPolicyDisableStatement(db, branch, input),
		db.prepare('DELETE FROM kiosk_stock_policy_projection_permit WHERE cabang_id = ?').bind(branch)
	]);
	// Only the matching audited transition acknowledges the event, including after a lost response.
	const saved = await db
		.prepare(
			`SELECT revision FROM stock_policy_transitions
		WHERE cabang_id = ? AND revision = ? AND previous_revision = ? AND mode = 'ignored'
		AND effective_at = ? AND actor_user_id = ? AND actor_role = ?`
		)
		.bind(
			branch,
			input.expectedRevision + 1,
			input.expectedRevision,
			input.now,
			input.actor.userId,
			input.actor.role
		)
		.first();
	if (!saved) throw new Error('Proyeksi kebijakan stok tidak cocok');
}

export async function requestKioskStockOwner<T>(
	platform: App.Platform | undefined,
	branch: BranchContext,
	path: string,
	input: unknown,
	onUnconfirmed = 'Koordinator belum dapat mengonfirmasi kebijakan stok. Muat ulang status sebelum mencoba lagi.'
): Promise<T> {
	const unavailable = () => new DomainError(503, onUnconfirmed);
	const hub = platform?.env.REALTIME_HUB;
	if (!hub) throw unavailable();
	const response = await hub
		.get(hub.idFromName(`cashier:${branch}`))
		.fetch(
			new Request(`https://cashier.internal${path}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ branch, input }),
				signal: AbortSignal.timeout(8000)
			})
		)
		.catch(() => {
			throw unavailable();
		});
	if ([400, 404, 409, 503].includes(response.status)) {
		const body = (await response.json().catch(() => null)) as { message?: string } | null;
		if (!body?.message) throw unavailable();
		throw new DomainError(response.status, body.message);
	}
	if (!response.ok) throw unavailable();
	return response.json();
}

export function requestKioskStockPolicy(
	platform: App.Platform | undefined,
	branch: BranchContext,
	input?: StockPolicyWrite
) {
	return requestKioskStockOwner<{ policy: StockPolicy; changed: boolean }>(
		platform,
		branch,
		OWNER_KIOSK_STOCK_POLICY,
		input
	);
}
