import {
	getD1Database,
	getDrizzleDb,
	normalizeBranch,
	requireBranch
} from '$lib/server/branchResolver';
import { DomainError } from '$lib/server/domainError';
import { notifyMenuChanged } from '$lib/server/webOrders/client';
import { publishBranchEvent, type RealtimeTable } from '$lib/server/realtimePublisher';
import { appendAuditLog } from '$lib/server/auditLog';
import type { D1Database } from '@cloudflare/workers-types';

/** Helper bersama untuk handler /api/data (GET reads & POST writes). */

export function getDb(platform: App.Platform | undefined, branch: string) {
	return getDrizzleDb(platform, requireBranch(branch));
}

export function getRawDb(platform: App.Platform | undefined, branch: string) {
	return getD1Database(platform?.env, requireBranch(branch));
}

export function newId() {
	return crypto.randomUUID();
}

export function payloadRows(
	payload: Record<string, unknown> | Record<string, unknown>[],
	branch: string
): Array<Record<string, unknown> & { id: string; cabang_id: string }> {
	const rows = Array.isArray(payload) ? payload : [payload];
	return rows.map((row) => {
		if (!row || typeof row !== 'object' || Array.isArray(row)) {
			throw new DomainError(400, 'Payload tidak valid', 'VALIDATION_ERROR');
		}
		const rawId = row.id != null && String(row.id).trim() !== '' ? String(row.id) : newId();
		return {
			...row,
			id: rawId,
			cabang_id: branch
		};
	});
}

export async function publish(
	platform: App.Platform | undefined,
	branch: string,
	table: RealtimeTable,
	action: 'insert' | 'update' | 'delete' | 'upsert',
	extra: Record<string, unknown> = {}
) {
	if (
		table === 'produk' ||
		table === 'kategori' ||
		table === 'stock_policy' ||
		table === 'bahan' ||
		table === 'resep_produk' ||
		table === 'tambahan'
	)
		notifyMenuChanged(platform, normalizeBranch(branch));
	await publishBranchEvent(platform?.env, branch, table, action, extra);
}

export async function auditDataChange(
	db: D1Database,
	branch: string,
	session: App.Locals['authSession'],
	table: string,
	action: string,
	entityId: string | number | null | undefined,
	metadata: Record<string, unknown> = {}
) {
	await appendAuditLog(db, requireBranch(branch), {
		action: `${table}.${action}`,
		entityType: table,
		entityId: entityId == null ? null : String(entityId),
		session,
		metadata
	});
}
