import assert from 'node:assert/strict';
import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from '../../lib/server/branchResolver';
import type { CheckoutSession } from '../../lib/server/checkout/types';
import { KIOSK_CATALOG_KEY } from '../../lib/server/kiosk/kioskCatalog';
import { seedKioskOrderHandoff } from '../../lib/server/kiosk/kioskOrderHandoff';
import { handleKioskWebOrder } from '../../lib/server/kiosk/kioskWebOrder';
import { NATIVE_PUSH_HOST } from '../../lib/server/nativeAndroidPush';
import { signPosPricingToken } from '../../lib/server/posPricingToken';
import { setWebOrderState } from '../../lib/server/webOrders/client';
import {
	verifyStageWebIntake,
	WEB_INTAKE_PROOF_HEADER
} from '../../lib/server/webOrders/intakeProof';
import { WebOrderError, type FetchLike } from '../../lib/server/webOrders/types';
import {
	acceptWebOrder,
	rejectWebOrder,
	reviewGroupOrder
} from '../../lib/server/webOrders/useCase';
import { formatDateYmdWita } from '../../lib/utils/dateTime';
import { POST as notify } from '../../routes/api/public/web-orders/notify/+server';
import { checkWebOrderOptions, seedKioskOptions } from './webOrderOptions';

interface FakeWebHarness {
	orders: Map<string, Record<string, unknown>>;
	fetchImpl: FetchLike;
}

export interface KioskCheckContext {
	db: D1Database;
	env: App.Platform['env'];
	platform: App.Platform;
	samarinda: BranchContext;
	session: CheckoutSession;
	concOther: CheckoutSession;
	token: string;
	fakeWeb: (initial: Array<Record<string, unknown>>) => FakeWebHarness;
	webOrder: (id: string, overrides?: Record<string, unknown>) => Record<string, unknown>;
	acceptOptions: (target: App.Platform) => (value: Record<string, unknown>) => Promise<unknown>;
}

const encoder = new TextEncoder();

async function signIntakeProof(
	secret: string,
	origin: string,
	outlet: string,
	orderId: string,
	readyAt: number
): Promise<string> {
	const message = `zpos-web-intake-v1\nPOST\n${origin}/api/public/web-orders/notify\n${outlet}\n${orderId}\n${readyAt}`;
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
	const sig = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
	return `v1.${orderId}.${readyAt}.${sig}`;
}

export async function runRealKioskAndContractChecks(ctx: KioskCheckContext) {
	const {
		db,
		env,
		platform,
		samarinda,
		session,
		concOther,
		token,
		fakeWeb,
		webOrder,
		acceptOptions
	} = ctx;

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

	const optionsKiosk = await seedRealKiosk();
	const verifyOptions = await seedKioskOptions(platform.env, optionsKiosk.map, optionsKiosk.now);
	await checkWebOrderOptions('ZT-KOP222', acceptOptions(optionsKiosk.routedPlatform));
	verifyOptions();

	// Kios aktif: dua kasir (actor berbeda) menerima ID sama bersamaan lewat acceptWebOrder.
	const realConc = await seedRealKiosk();
	const realConcWeb = fakeWeb([
		webOrder('ZT-KCC222', { uniqueCode: 22, payTotal: 15022, items: kioskWebItem(1) })
	]);
	const [realConc1, realConc2] = await Promise.all([
		acceptWebOrder(realConc.routedPlatform, samarinda, session, 'ZT-KCC222', {
			fetchImpl: realConcWeb.fetchImpl
		}),
		acceptWebOrder(realConc.routedPlatform, samarinda, concOther, 'ZT-KCC222', {
			fetchImpl: realConcWeb.fetchImpl
		})
	]);
	assert.deepEqual(
		[realConc1.idempotent, realConc2.idempotent].sort(),
		[false, true],
		'koordinator: satu recorded, satu replayed'
	);
	assert.equal(realConc1.nomor_harian, realConc2.nomor_harian);
	assert.ok(realConc1.nomor_harian && realConc1.nomor_harian > 0);
	assert.equal(kioskSaleKeys(realConc.map, 'ZT-KCC222'), 1);
	assert.equal(kioskRecord(realConc.map, 'ZT-KCC222')?.receipt.total_amount, 15000);
	assert.equal(kioskRecord(realConc.map, 'ZT-KCC222')?.orderNumber, realConc1.nomor_harian);
	assert.deepEqual(kioskTotals(realConc.map), {
		cashSales: 0,
		nonCashSales: 15000,
		saleCount: 1
	});
	assert.equal(kioskCounter(realConc.map, realConc.now), 1);
	assert.equal(kioskProjectionCount(realConc.map, 'ZT-KCC222'), 1, 'satu event proyeksi');
	assert.equal(await kioskD1Count('ZT-KCC222'), 0, 'belum terproyeksi: tidak ada baris D1 ganda');
	assert.equal(realConcWeb.orders.get('ZT-KCC222')?.state, 'PREPARING');
	assert.equal(realConcWeb.orders.get('ZT-KCC222')?.queueNumber, realConc1.nomor_harian);

	// Kios aktif: respons terima hilang sesudah commit koordinator, kasir mengulang ID sama.
	const realLost = await seedRealKiosk();
	const realLostWeb = fakeWeb([
		webOrder('ZT-LSK222', { uniqueCode: 55, payTotal: 15055, items: kioskWebItem(1) })
	]);
	const realLostFirst = await acceptWebOrder(
		realLost.routedPlatform,
		samarinda,
		session,
		'ZT-LSK222',
		{
			fetchImpl: async (input, init) =>
				init?.method === 'POST'
					? new Response(null, { status: 503 })
					: realLostWeb.fetchImpl(input, init)
		}
	);
	assert.equal(realLostFirst.idempotent, false);
	assert.equal(realLostFirst.webSynced, false);
	assert.ok(realLostFirst.nomor_harian && realLostFirst.nomor_harian > 0);
	assert.deepEqual(kioskTotals(realLost.map), {
		cashSales: 0,
		nonCashSales: 15000,
		saleCount: 1
	});
	const realLostRetry = await acceptWebOrder(
		realLost.routedPlatform,
		samarinda,
		concOther,
		'ZT-LSK222',
		{ fetchImpl: realLostWeb.fetchImpl }
	);
	assert.equal(realLostRetry.idempotent, true, 'inspect koordinator menemukan commit pertama');
	assert.equal(realLostRetry.nomor_harian, realLostFirst.nomor_harian);
	assert.equal(realLostRetry.webSynced, true);
	assert.equal(kioskSaleKeys(realLost.map, 'ZT-LSK222'), 1);
	assert.equal(kioskRecord(realLost.map, 'ZT-LSK222')?.receipt.total_amount, 15000);
	assert.deepEqual(kioskTotals(realLost.map), {
		cashSales: 0,
		nonCashSales: 15000,
		saleCount: 1
	});
	assert.equal(kioskCounter(realLost.map, realLost.now), 1);
	assert.equal(kioskProjectionCount(realLost.map, 'ZT-LSK222'), 1);
	assert.equal(await kioskD1Count('ZT-LSK222'), 0);
	assert.equal(realLostWeb.orders.get('ZT-LSK222')?.state, 'PREPARING');
	assert.equal(realLostWeb.orders.get('ZT-LSK222')?.queueNumber, realLostFirst.nomor_harian);

	// Kios aktif: dua ID berbeda bersamaan, masing-masing satu record koordinator.
	const realDif = await seedRealKiosk();
	const realDifWeb = fakeWeb([
		webOrder('ZT-KDF222', { uniqueCode: 22, payTotal: 15022, items: kioskWebItem(1) }),
		webOrder('ZT-KDF333', {
			uniqueCode: 33,
			total: 30000,
			payTotal: 30033,
			items: kioskWebItem(2)
		})
	]);
	const [realDif1, realDif2] = await Promise.all([
		acceptWebOrder(realDif.routedPlatform, samarinda, session, 'ZT-KDF222', {
			fetchImpl: realDifWeb.fetchImpl
		}),
		acceptWebOrder(realDif.routedPlatform, samarinda, concOther, 'ZT-KDF333', {
			fetchImpl: realDifWeb.fetchImpl
		})
	]);
	assert.equal(realDif1.idempotent, false);
	assert.equal(realDif2.idempotent, false);
	assert.ok(realDif1.nomor_harian && realDif2.nomor_harian);
	assert.notEqual(realDif1.nomor_harian, realDif2.nomor_harian);
	assert.deepEqual(
		[realDif1.nomor_harian, realDif2.nomor_harian].sort((a, b) => Number(a) - Number(b)),
		[1, 2]
	);
	assert.equal(kioskSaleKeys(realDif.map, 'ZT-KDF222'), 1);
	assert.equal(kioskSaleKeys(realDif.map, 'ZT-KDF333'), 1);
	assert.equal(kioskRecord(realDif.map, 'ZT-KDF222')?.receipt.total_amount, 15000);
	assert.equal(kioskRecord(realDif.map, 'ZT-KDF222')?.orderNumber, realDif1.nomor_harian);
	assert.equal(kioskRecord(realDif.map, 'ZT-KDF333')?.receipt.total_amount, 30000);
	assert.equal(kioskRecord(realDif.map, 'ZT-KDF333')?.orderNumber, realDif2.nomor_harian);
	assert.deepEqual(kioskTotals(realDif.map), {
		cashSales: 0,
		nonCashSales: 45000,
		saleCount: 2
	});
	assert.equal(kioskCounter(realDif.map, realDif.now), 2);
	assert.equal(kioskProjectionCount(realDif.map, 'ZT-KDF222'), 1);
	assert.equal(kioskProjectionCount(realDif.map, 'ZT-KDF333'), 1);
	assert.equal(await kioskD1Count('ZT-KDF222'), 0);
	assert.equal(await kioskD1Count('ZT-KDF333'), 0);
	assert.equal(realDifWeb.orders.get('ZT-KDF222')?.queueNumber, realDif1.nomor_harian);
	assert.equal(realDifWeb.orders.get('ZT-KDF333')?.queueNumber, realDif2.nomor_harian);

	// Kontrak HTTP 410 order_closed: KIOSK_QRIS yang kedaluwarsa tidak dianggap webSynced atau 502.
	const closedFetch: FetchLike = async () =>
		Response.json({ error: 'order_closed' }, { status: 410 });
	assert.equal(
		await setWebOrderState(
			{ baseUrl: 'https://pesan.example.test', token },
			'juanda',
			'ZT-CLS222',
			'CONFIRMED',
			closedFetch
		),
		'closed'
	);
	const closedKiosk = await seedRealKiosk();
	const closedOrderWeb = fakeWeb([
		webOrder('ZT-CLS333', {
			channel: 'KIOSK',
			uniqueCode: 0,
			payTotal: 15000,
			items: kioskWebItem(1)
		})
	]);
	const closedAccept = await acceptWebOrder(
		closedKiosk.routedPlatform,
		samarinda,
		session,
		'ZT-CLS333',
		{
			verifiedKioskPayTotal: 15000,
			fetchImpl: async (input, init) =>
				init?.method === 'POST'
					? Response.json({ error: 'order_closed' }, { status: 410 })
					: closedOrderWeb.fetchImpl(input, init)
		}
	);
	assert.equal(closedAccept.webSynced, false, '410 order_closed tidak boleh dilaporkan webSynced');
	await assert.rejects(
		reviewGroupOrder(platform, samarinda, 'ZT-CLS444', 'APPROVED', { fetchImpl: closedFetch }),
		(error: unknown) => error instanceof WebOrderError && error.status === 409
	);
	const closedRejectWeb = fakeWeb([
		webOrder('ZT-CLS555', {
			channel: 'KIOSK',
			uniqueCode: 0,
			payTotal: 15000,
			items: kioskWebItem(1)
		})
	]);
	await assert.rejects(
		rejectWebOrder(closedKiosk.routedPlatform, samarinda, 'ZT-CLS555', {
			fetchImpl: async (input, init) =>
				init?.method === 'POST'
					? Response.json({ error: 'order_closed' }, { status: 410 })
					: closedRejectWeb.fetchImpl(input, init)
		}),
		(error: unknown) => error instanceof WebOrderError && error.status === 409
	);

	// Verifikasi x-zpos-web-intake-proof di POST /api/public/web-orders/notify -> kickStageNativePush.
	const intakeKey = 'a'.repeat(64);
	const stagingOrigin = `https://${NATIVE_PUSH_HOST}`;
	const notifyUrl = new URL(`${stagingOrigin}/api/public/web-orders/notify?outlet=juanda`);
	const nowMs = Date.now();
	const validProof = await signIntakeProof(intakeKey, stagingOrigin, 'juanda', 'ZT-NTF222', nowMs);
	const expiredProof = await signIntakeProof(
		intakeKey,
		stagingOrigin,
		'juanda',
		'ZT-NTF222',
		nowMs - 120_000
	);
	assert.equal(
		await verifyStageWebIntake(
			notifyUrl,
			validProof,
			{ POS_ANDROID_WEB_INTAKE_KEY: intakeKey },
			samarinda,
			nowMs + 1000
		),
		'ZT-NTF222'
	);
	assert.equal(
		await verifyStageWebIntake(
			notifyUrl,
			expiredProof,
			{ POS_ANDROID_WEB_INTAKE_KEY: intakeKey },
			samarinda,
			nowMs
		),
		null
	);
	assert.equal(
		await verifyStageWebIntake(
			new URL('https://other.example/api/public/web-orders/notify?outlet=juanda'),
			validProof,
			{ POS_ANDROID_WEB_INTAKE_KEY: intakeKey },
			samarinda,
			nowMs
		),
		null
	);

	const pushEvents: string[] = [];
	const wsEvents: string[] = [];
	const pushWaiters: Promise<unknown>[] = [];
	const notifyPlatform = {
		env: {
			WEB_ORDERS_TOKEN: token,
			BRANCH_ACCOUNT_MODE: 'backend',
			BRANCH_ACCOUNT_IDENTITY: 'samarinda',
			BRANCH_PUBLIC_ORIGIN: stagingOrigin,
			POS_ANDROID_WEB_INTAKE_KEY: intakeKey,
			NATIVE_ANDROID_PUSH_MODE: 'staging',
			NATIVE_ANDROID_PUSH_HOST: NATIVE_PUSH_HOST,
			NATIVE_ANDROID_FCM_PROJECT_ID: 'zatiaraspos-staging',
			NATIVE_ANDROID_FCM_CREDENTIALS: JSON.stringify({
				type: 'service_account',
				project_id: 'zatiaraspos-staging',
				client_email: 'fixture@zatiaraspos-staging.iam.gserviceaccount.com',
				token_uri: 'https://oauth2.googleapis.com/token',
				private_key: '-----BEGIN PRIVATE KEY-----\nZml4dHVyZQ==\n-----END PRIVATE KEY-----\n'
			}),
			REALTIME_HUB: {
				idFromName: (name: string) => name,
				get: () => ({
					fetch: async (req: Request) => {
						wsEvents.push(await req.text());
						return new Response(null, { status: 204 });
					}
				})
			},
			NATIVE_ANDROID_PUSH: {
				idFromName: (name: string) => name,
				get: () => ({
					fetch: async (req: Request) => {
						const body = (await req.json()) as { id?: string };
						if (body.id) pushEvents.push(body.id);
						return Response.json({ ok: true });
					}
				})
			}
		},
		context: {
			waitUntil: (task: Promise<unknown>) => void pushWaiters.push(task)
		}
	} as unknown as App.Platform;

	const sendNotify = (proof?: string) =>
		notify({
			request: new Request(notifyUrl, {
				method: 'POST',
				headers: {
					authorization: `Bearer ${token}`,
					...(proof ? { [WEB_INTAKE_PROOF_HEADER]: proof } : {})
				}
			}),
			url: notifyUrl,
			platform: notifyPlatform
		} as Parameters<typeof notify>[0]);

	assert.equal((await sendNotify(validProof)).status, 204);
	assert.equal((await sendNotify('v1.ZT-BAD222.1.' + '0'.repeat(64))).status, 204);
	assert.equal((await sendNotify()).status, 204);
	await Promise.all(pushWaiters);
	assert.equal(wsEvents.length, 3, 'WebSocket notify tetap berjalan walau proof kosong/invalid');
	assert.deepEqual(pushEvents, ['web:ZT-NTF222'], 'hanya proof valid yang memicu push Android');
}
