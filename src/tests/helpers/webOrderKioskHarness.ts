import assert from 'node:assert/strict';
import { KIOSK_CATALOG_KEY } from '../../lib/server/kiosk/kioskCatalog';
import { seedKioskOrderHandoff } from '../../lib/server/kiosk/kioskOrderHandoff';
import { handleKioskWebOrder } from '../../lib/server/kiosk/kioskWebOrder';
import { signPosPricingToken } from '../../lib/server/posPricingToken';
import { formatDateYmdWita } from '../../lib/utils/dateTime';
import type { KioskCheckContext } from './webOrderKioskContext';

export function createKioskHarness({
	db,
	env,
	samarinda,
	session
}: {
	db: KioskCheckContext['db'];
	env: KioskCheckContext['env'];
	samarinda: KioskCheckContext['samarinda'];
	session: KioskCheckContext['session'];
}) {
	// Koordinator kios asli (handleKioskWebOrder -> recordCoordinatedSale) di atas storage DO
	// palsu dengan transaction terserialisasi + rollback.
	const fakeDoStorage = () => {
		const map = new Map<string, unknown>();
		const copy = <T>(value: T): T => (value === undefined ? value : structuredClone(value));
		const tx = {
			get: async (key: string) => copy(map.get(key)),
			put: async (key: string, value: unknown) => void map.set(key, copy(value)),
			delete: async (key: string) => void map.delete(key)
		};
		let chain: Promise<unknown> = Promise.resolve();
		const storage = {
			get: tx.get,
			put: tx.put,
			transaction: <T>(run: (txArg: typeof tx) => Promise<T>): Promise<T> => {
				const task = async (): Promise<T> => {
					const snapshot = new Map([...map].map(([key, value]) => [key, copy(value)]));
					try {
						return await run(tx);
					} catch (error) {
						map.clear();
						for (const [key, value] of snapshot) map.set(key, value);
						throw error;
					}
				};
				const result = chain.then(task, task);
				chain = result.catch(() => undefined);
				return result;
			}
		};
		return {
			map,
			put: tx.put,
			storage: storage as unknown as Parameters<typeof handleKioskWebOrder>[0]
		};
	};
	interface FakeSaleRecord {
		orderNumber: number;
		receipt: { total_amount: number };
	}
	const seedRealKiosk = async () => {
		const { map, put, storage } = fakeDoStorage();
		const now = Date.now();
		const priceToken = await signPosPricingToken(env, {
			kind: 'catalog_product',
			branch: 'samarinda',
			data: { id: 'p-web', nama: 'Jus  Web', harga: 15000 },
			ttlMs: 3600_000,
			now
		});
		await seedKioskOrderHandoff(
			storage,
			{ date: formatDateYmdWita(new Date(now)), lastNumber: 0 },
			{ mode: 'ignored', products: [], ingredients: [], addOns: [] }
		);
		await put('shift:active', {
			id: 'shift-web-uji',
			userId: session.userId,
			openingCash: 0,
			openedAt: now - 1000
		});
		await put(KIOSK_CATALOG_KEY, {
			version: 2,
			branch: 'samarinda',
			products: [
				{
					id: 'p-web',
					nama: 'Jus  Web',
					harga: 15000,
					harga_jumbo: null,
					is_active: true,
					price_token: priceToken,
					ekstra_ids: []
				}
			],
			categories: [],
			addOns: [],
			fetched_at: new Date(now).toISOString(),
			expires_at: new Date(now + 3600_000).toISOString(),
			signing_key_id: 'test'
		});
		const routedPlatform = {
			env: {
				...env,
				REALTIME_HUB: {
					idFromName: (name: string) => name,
					get: () => ({
						fetch: async (request: Request) => {
							const { branch: reqBranch, input } = (await request.json()) as {
								branch: string;
								input: unknown;
							};
							assert.equal(reqBranch, 'samarinda');
							try {
								return Response.json(
									await handleKioskWebOrder(
										storage,
										{ env } as unknown as App.Platform,
										samarinda,
										input,
										now
									)
								);
							} catch (error) {
								const status = (error as { status?: number })?.status ?? 500;
								return Response.json(
									{ message: error instanceof Error ? error.message : 'gagal' },
									{ status }
								);
							}
						}
					})
				}
			}
		} as unknown as App.Platform;
		return { map, now, routedPlatform };
	};
	const kioskRecord = (map: Map<string, unknown>, orderId: string) =>
		map.get(`sale:request:web:${orderId}`) as FakeSaleRecord | undefined;
	const kioskSaleKeys = (map: Map<string, unknown>, orderId: string) =>
		[...map.keys()].filter((key) => key === `sale:request:web:${orderId}`).length;
	const kioskProjectionCount = (map: Map<string, unknown>, orderId: string) =>
		[...map.entries()].filter(
			([key, value]) =>
				key.startsWith('projection:event:') &&
				(value as { recordKey?: string })?.recordKey === `sale:request:web:${orderId}`
		).length;
	const kioskTotals = (map: Map<string, unknown>) =>
		map.get('shift:totals:shift-web-uji') as
			{ cashSales: number; nonCashSales: number; saleCount: number } | undefined;
	const kioskCounter = (map: Map<string, unknown>, now: number) =>
		map.get('sale:counter:' + formatDateYmdWita(new Date(now))) as number | undefined;
	const kioskWebItem = (qty: number) => [
		{ menuItemId: 'm1', posProductId: 'p-web', name: 'Jus Web', qty, unitPrice: 15000 }
	];
	const kioskD1Count = async (orderId: string) =>
		(
			await db
				.prepare(
					`SELECT COUNT(*) AS n FROM buku_kas
					 WHERE cabang_id = 'samarinda' AND idempotency_key = ?`
				)
				.bind(`kiosk:web:${orderId}`)
				.first<{ n: number }>()
		)?.n;

	return {
		seedRealKiosk,
		kioskRecord,
		kioskSaleKeys,
		kioskProjectionCount,
		kioskTotals,
		kioskCounter,
		kioskWebItem,
		kioskD1Count
	};
}
