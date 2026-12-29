import assert from 'node:assert/strict';
import { branchContext } from '../../lib/server/branchResolver';
import { StockReconciliationError } from '../../lib/server/stock/stockReconciliationModel';
import { createTestD1 } from './testD1';

export const { db, close } = await createTestD1();
export const samarinda = branchContext('samarinda');
export const balikpapan = branchContext('balikpapan');
export const owner = { userId: 'owner-reconciliation', role: 'pemilik' };

export async function expectReconciliationStatus(
	run: () => unknown,
	status: number
): Promise<void> {
	await assert.rejects(
		async () => run(),
		(error: unknown) => error instanceof StockReconciliationError && error.status === status
	);
}

export async function expectHttpStatus(run: () => unknown, status: number): Promise<void> {
	await assert.rejects(
		async () => run(),
		(error: { status?: number }) => error.status === status
	);
}

export function session(role: string, branch = 'samarinda') {
	return {
		id: `session-${role}-${branch}`,
		userId: `${role}-1`,
		username: role,
		role,
		branch,
		createdAt: 0,
		expiresAt: Date.now() + 60_000,
		unlockedPages: [],
		unlockExpiresAt: 0
	};
}

export function routeEvent(
	method: 'POST' | 'PUT' | 'DELETE',
	role: string,
	body: unknown,
	options: { branch?: string; id?: string } = {}
) {
	const branch = options.branch ?? 'samarinda';
	return {
		request: new Request('https://test.invalid/api/pengaturan/stok/reconciliation', {
			method,
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		}),
		params: { id: options.id ?? '' },
		locals: { authSession: session(role, branch) },
		platform: {
			env: {
				DB_SAMARINDA_GROUP: db,
				DB_BALIKPAPAN_GROUP: db
			}
		}
	};
}

export function countInputs(
	items: Array<{ entity_type: 'produk' | 'bahan'; entity_id: string }>,
	targets: Record<string, number>
) {
	return items.map((item) => ({
		entityType: item.entity_type,
		entityId: item.entity_id,
		countedQuantity: targets[`${item.entity_type}:${item.entity_id}`]
	}));
}
