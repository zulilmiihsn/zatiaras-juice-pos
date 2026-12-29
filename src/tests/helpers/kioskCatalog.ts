import assert from 'node:assert/strict';
import type { D1Database, DurableObjectStorage } from '@cloudflare/workers-types';
import type { BranchContext } from '../../lib/server/branchResolver';
import { handleOwnerKioskCatalogRequest } from '../../lib/server/kiosk/kioskCatalogCommand';
import { projectKioskCatalog } from '../../lib/server/kiosk/kioskCatalogProjection';
import type { KioskCatalogRecord } from '../../lib/server/kiosk/kioskCatalogRecord';

/** Storage Durable Object palsu: cukup untuk transaction, get, dan put. */
export function memoryStorage(initial: Record<string, unknown>) {
	const data = new Map<string, unknown>(Object.entries(initial));
	const storage = {
		get: async (key: string) => data.get(key),
		put: async (key: string, value: unknown) => {
			data.set(key, value);
		},
		transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(storage)
	};
	return { storage: storage as unknown as DurableObjectStorage, data };
}

export function createCatalogFixture(db: D1Database, branch: BranchContext) {
	const commands: Array<Record<string, unknown>> = [];
	const { storage, data } = memoryStorage({
		'shift:active': { id: 'shift-1' },
		'inventory:mode': 'ignored'
	});
	async function project() {
		const sequence = data.get('projection:tail') as number;
		const record = data.get('catalog:change:' + sequence) as KioskCatalogRecord;
		await projectKioskCatalog(db, branch, record);
		data.set('projection:ack', sequence);
	}
	async function handle(request: Request) {
		if (new URL(request.url).pathname !== '/owner/catalog') return Response.json({ ok: true });
		const payload = (await request.json()) as { branch: string; input: Record<string, unknown> };
		assert.equal(payload.branch, branch);
		const { input } = payload;
		if (input.action !== 'recipe_status') commands.push(input);
		if (input.action !== 'recipe' && input.action !== 'recipe_status')
			return Response.json({ ok: true, pending_sync: false });
		return handleOwnerKioskCatalogRequest(storage, input, undefined, async () => {
			if (data.has('projection:ack')) await project();
		});
	}
	const platform = {
		env: {
			DB_BERAU_GROUP: db,
			REALTIME_HUB: {
				idFromName: (name: string) => name,
				get: () => ({ fetch: handle })
			}
		}
	} as unknown as App.Platform;
	return { platform, commands, project };
}
