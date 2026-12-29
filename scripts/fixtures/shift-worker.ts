// Test-only entry: seed-closed simulates an already reconciled branch, never a public route.
import type {
	D1Database,
	DurableObjectNamespace,
	DurableObjectState,
	Request as WorkerRequest
} from '@cloudflare/workers-types';
import {
	getBranchDbBinding,
	type BranchContext,
	type BranchDbBinding
} from '../../src/lib/server/branchResolver';
import { recordCoordinatedSale } from '../../src/lib/server/checkout/coordinatedSale';
import { CheckoutDomainError } from '../../src/lib/server/checkout/utils';
import { signPosPricingToken } from '../../src/lib/server/posPricingToken';
import { MS_PER_DAY } from '../../src/lib/constants/time';
import {
	acknowledgeKioskProjection,
	peekKioskProjection
} from '../../src/lib/server/kiosk/kioskProjectionQueue';
import {
	drainKioskProjection,
	projectKioskEvent
} from '../../src/lib/server/kiosk/kioskD1Projection';
import { seedKioskOrderHandoff } from '../../src/lib/server/kiosk/kioskOrderHandoff';
import { formatDateYmdWita } from '../../src/lib/utils/dateTime';
import {
	KIOSK_CATALOG_KEY,
	KIOSK_CATALOG_RETRY_KEY
} from '../../src/lib/server/kiosk/kioskCatalog';
import { hashPin } from '../../src/lib/server/pinHash';
import { openCoordinatedShift } from '../../src/lib/server/kiosk/coordinatedShift';

import { RealtimeDurableObject } from '../../src/lib/server/kiosk/cashierRealtimeHub';

export class ShiftFixture {
	constructor(
		private ctx: DurableObjectState,
		private env: Partial<Record<BranchDbBinding, D1Database>>
	) {}

	private async databaseWithQuota(binding: BranchDbBinding) {
		const quota = await this.ctx.storage.get<string>('fixture:quota');
		const db = this.env[binding];
		if (!quota || !db) return db;
		return {
			prepare(sql: string) {
				if (quota === 'read' || !/^\s*SELECT\b/i.test(sql))
					throw new Error(`D1_ERROR: daily ${quota} limit exceeded`);
				return db.prepare(sql);
			}
		};
	}

	async fetch(req: Request) {
		if (new URL(req.url).pathname.endsWith('/seed-closed')) {
			await this.ctx.storage.put('shift:active', null);
			return Response.json(true);
		}
		if (new URL(req.url).pathname.endsWith('/seed-unlocked')) {
			await this.ctx.storage.put('shift:open-policy', 'unlocked');
			return Response.json(true);
		}
		const [, branchName, actionName] = new URL(req.url).pathname.split('/');
		const branch = branchName as BranchContext;
		if (actionName === 'seed-numbering')
			return Response.json(
				await seedKioskOrderHandoff(
					this.ctx.storage,
					{
						date: formatDateYmdWita(new Date()),
						lastNumber: await req.json()
					},
					{
						mode: 'tracked',
						products: [
							{
								id: 'juice',
								remaining: 7,
								recipe: [
									{ ingredientId: 'fruit', amount: 1, porsi: 'reguler' },
									{ ingredientId: 'fruit', amount: 2, porsi: 'jumbo' }
								]
							}
						],
						ingredients: [
							{ id: 'fruit', remaining: 8 },
							{ id: 'gel', remaining: 1 }
						],
						addOns: [{ id: 'jelly', usage: { ingredientId: 'gel', amount: 1 } }]
					}
				)
			);
		if (actionName === 'fixture-catalog') {
			const snapshot = await this.ctx.storage.get<{ expires_at: string }>(KIOSK_CATALOG_KEY);
			const expiresAt = await req.json<string | null>();
			if (snapshot && expiresAt) {
				snapshot.expires_at = expiresAt;
				await this.ctx.storage.put(KIOSK_CATALOG_KEY, snapshot);
			}
			return Response.json(snapshot?.expires_at ?? null);
		}
		if (actionName === 'fixture-catalog-retry-now') {
			await this.ctx.storage.delete(KIOSK_CATALOG_RETRY_KEY);
			return Response.json(true);
		}
		if (actionName === 'fixture-pin-hash') return Response.json(await hashPin(await req.json()));
		if (actionName === 'quota') {
			await this.ctx.storage.put('fixture:quota', await req.json());
			return Response.json(true);
		}
		if (
			actionName === 'project' ||
			actionName === 'project-aged' ||
			actionName === 'handoff' ||
			actionName === 'initialize' ||
			actionName === 'activate' ||
			actionName === 'rollback'
		) {
			const binding = getBranchDbBinding(branch);
			const db = await this.databaseWithQuota(binding);
			const env = {
				[binding]: db,
				KIOSK_PROJECTION_BRANCHES: 'samarinda,balikpapan,berau',
				POS_PRICE_SIGNING_KEY: await this.ctx.storage.get('fixture:price-key')
			};
			if (actionName === 'project-aged') {
				const clock = Date.now;
				Date.now = () => clock() + 4 * 24 * 60 * 60 * 1000;
				try {
					await drainKioskProjection(this.ctx.storage, { env }, branch);
					return Response.json({ ok: true });
				} catch (error) {
					return Response.json({
						failed: true,
						error: error instanceof Error ? error.message : 'Unknown'
					});
				} finally {
					Date.now = clock;
				}
			}
			const hub = new RealtimeDurableObject(
				this.ctx as unknown as ConstructorParameters<typeof RealtimeDurableObject>[0],
				env
			);
			try {
				return await hub.fetch(
					new Request(
						'https://cashier.internal/projection/' +
							(actionName === 'project'
								? 'drain'
								: actionName === 'initialize'
									? 'initialize'
									: actionName === 'activate'
										? 'activate-production'
										: actionName === 'rollback'
											? 'rollback-production'
											: 'prepare-numbering'),
						{
							method: 'POST',
							body: JSON.stringify({ branch })
						}
					)
				);
			} catch (error) {
				return Response.json({
					failed: true,
					error: error instanceof Error ? error.message : 'Unknown'
				});
			}
		}
		if (actionName === 'fixture-sale-before-ack' || actionName === 'fixture-catat-before-ack') {
			// Simulasikan worker berhenti sesudah komit D1, tepat sebelum konfirmasi jurnal.
			const event = await peekKioskProjection(this.ctx.storage);
			const expected =
				actionName === 'fixture-sale-before-ack' ? 'sale-recorded' : 'catat-recorded';
			if (event?.kind !== expected) throw new Error('Jenis antrean proyeksi tidak sesuai');
			const env = {
				...this.env,
				POS_PRICE_SIGNING_KEY: await this.ctx.storage.get<string>('fixture:price-key')
			};
			await projectKioskEvent({ env }, branch, event);
			return Response.json({ sequence: event.sequence });
		}
		if (actionName === 'projection-peek')
			return Response.json(await peekKioskProjection(this.ctx.storage));
		if (actionName === 'projection-ack')
			return Response.json(await acknowledgeKioskProjection(this.ctx.storage, await req.json()));
		if (actionName === 'sale' || actionName === 'sale-token') {
			const env = { POS_PRICE_SIGNING_KEY: crypto.randomUUID() };
			env.POS_PRICE_SIGNING_KEY = await this.ctx.storage.transaction(async (tx) => {
				const key = await tx.get<string>('fixture:price-key');
				if (key) return key;
				await tx.put('fixture:price-key', env.POS_PRICE_SIGNING_KEY);
				return env.POS_PRICE_SIGNING_KEY;
			});
			const now = Date.now();
			if (actionName === 'sale-token') {
				const product = { id: 'juice', nama: 'Jus', harga: 10000, harga_jumbo: 15000 };
				const extra = { id: 'jelly', nama: 'Jeli', harga: 2000 };
				const ttlMs = 2 * MS_PER_DAY;
				const extraToken = await signPosPricingToken(env, {
					branch,
					kind: 'catalog_add_on',
					data: extra,
					ttlMs,
					now
				});
				const token = await signPosPricingToken(env, {
					branch,
					kind: 'catalog_product',
					data: product,
					ttlMs,
					now
				});
				const catalog = {
					version: 2,
					branch,
					products: [{ ...product, is_active: true, price_token: token, ekstra_ids: ['jelly'] }],
					categories: [],
					addOns: [{ ...extra, is_active: true, price_token: extraToken }],
					fetched_at: new Date(now).toISOString(),
					expires_at: new Date(now + ttlMs).toISOString(),
					signing_key_id: 'current'
				};
				return Response.json({ token, catalog });
			}
			try {
				return Response.json(
					await recordCoordinatedSale(
						this.ctx.storage,
						{ env },
						branch,
						'fixture-user',
						await req.json(),
						now
					)
				);
			} catch (error) {
				if (!(error instanceof CheckoutDomainError)) throw error;
				return Response.json({ saleError: error.status });
			}
		}
		if (actionName === 'web-order') {
			const hub = new RealtimeDurableObject(
				this.ctx as unknown as ConstructorParameters<typeof RealtimeDurableObject>[0],
				{
					...this.env,
					POS_PRICE_SIGNING_KEY: await this.ctx.storage.get('fixture:price-key')
				}
			);
			return hub.fetch(new Request('https://cashier.internal/web-order/command', req));
		}
		if (
			actionName === 'web-orders' ||
			actionName === 'owner' ||
			actionName === 'production' ||
			actionName === 'ledger'
		) {
			const binding = getBranchDbBinding(branch);
			const hub = new RealtimeDurableObject(
				this.ctx as unknown as ConstructorParameters<typeof RealtimeDurableObject>[0],
				{
					...this.env,
					...(actionName === 'ledger' ? { [binding]: await this.databaseWithQuota(binding) } : {}),
					POS_PRICE_SIGNING_KEY: await this.ctx.storage.get('fixture:price-key')
				}
			);
			return hub.fetch(
				new Request(
					'https://cashier.internal/' + new URL(req.url).pathname.split('/').slice(2).join('/'),
					req
				)
			);
		}
		const action = new URL(req.url).pathname.split('/device/')[1];
		if (action) {
			const hub = new RealtimeDurableObject(
				this.ctx as unknown as ConstructorParameters<typeof RealtimeDurableObject>[0],
				{ POS_PRICE_SIGNING_KEY: await this.ctx.storage.get('fixture:price-key') }
			);
			return hub.fetch(new Request('https://cashier.internal/device/' + action, req));
		}
		const input = await req.json();
		return Response.json(
			await this.ctx.storage.transaction((tx) => openCoordinatedShift(tx, input))
		);
	}
}
export default {
	fetch(req: WorkerRequest, env: { SHIFT: DurableObjectNamespace }) {
		const url = new URL(req.url);
		const branch = url.pathname.split('/')[1];
		const name = url.searchParams.has('recovery') ? `recovery:${branch}` : branch;
		return env.SHIFT.get(env.SHIFT.idFromName(name)).fetch(req);
	}
};
