import assert from 'node:assert/strict';
import { writeStockPolicy } from '../../lib/server/stock/stockPolicy';
import {
	acceptWebOrder,
	listWebOrdersForBranch,
	rejectWebOrder,
	reviewGroupOrder,
	syncWebOrderProgress
} from '../../lib/server/webOrders/useCase';
import { WebOrderError } from '../../lib/server/webOrders/types';
import { loadPublicMenu } from '../../lib/server/webOrders/publicMenu';
import { GET as MenuGet } from '../../routes/api/public/menu/+server';
import { POST as notify } from '../../routes/api/public/web-orders/notify/+server';
import { checkWebOptionsD1, checkWebOrderOptions, seedWebOrderOptions } from './webOrderOptions';
import { runRealKioskAndContractChecks } from './webOrderKioskChecks';
import type { checkWebOrderAcceptance } from './webOrderAcceptChecks';
import type { checkWebOrderProgressAndMenu } from './webOrderProgressChecks';
import {
	TOKEN,
	db,
	samarinda,
	session,
	kasirSession,
	env,
	platform,
	fakeWeb,
	webOrder,
	groupOrder,
	outletOrder
} from './webOrderFixture';

export async function checkWebOrderEndpoints({
	group,
	concOther
}: Pick<Awaited<ReturnType<typeof checkWebOrderAcceptance>>, 'group'> &
	Awaited<ReturnType<typeof checkWebOrderProgressAndMenu>>) {
	await assert.rejects(
		loadPublicMenu(platform, 'outlet-asing'),
		(e: unknown) => e instanceof WebOrderError && e.status === 404
	);
	// Endpoint: tanpa token, token salah, dan token benar.
	const menuPlatform = {
		env: {
			WEB_ORDERS_TOKEN: TOKEN,
			DB_SAMARINDA_GROUP: db,
			DB_BERAU_GROUP: db,
			DB_BALIKPAPAN_GROUP: db
		}
	} as unknown as App.Platform;
	const notifications: unknown[] = [];
	const notifyPlatform = {
		env: {
			WEB_ORDERS_TOKEN: TOKEN,
			BRANCH_ACCOUNT_IDENTITY: 'samarinda',
			REALTIME_HUB: {
				idFromName: (branch: string) => branch,
				get: (branch: string) => ({
					fetch: async (request: Request) => {
						notifications.push({ branch, payload: await request.json() });
						return new Response(null, { status: 204 });
					}
				})
			}
		}
	} as unknown as App.Platform;
	const signal = async (query: string, authorization?: string, body?: string) => {
		const url = new URL('https://pos.test/api/public/web-orders/notify?' + query);
		const request = new Request(url, {
			method: 'POST',
			body,
			headers: authorization ? { authorization } : {}
		});
		return notify({ request, url, platform: notifyPlatform } as never);
	};
	const bearer = 'Bearer ' + TOKEN;
	await assert.rejects(signal('outlet=juanda'), { status: 401 });
	await assert.rejects(signal('outlet=juanda', 'Bearer invalid'), { status: 401 });
	await assert.rejects(signal('outlet=juanda', bearer, '{}'), { status: 400 });
	await assert.rejects(signal('outlet=juanda&outlet=juanda', bearer), { status: 400 });
	await assert.rejects(signal('outlet=merah-delima', bearer), { status: 404 });
	await assert.rejects(signal('outlet=unknown', bearer), { status: 404 });
	assert.equal(notifications.length, 0);
	assert.equal((await signal('outlet=juanda', bearer)).status, 204);
	assert.equal(notifications.length, 1);
	const notificationUrl = new URL('https://pos.test/api/public/web-orders/notify?outlet=juanda');
	const streamed = (body: string) =>
		notify({
			request: new Request(notificationUrl, {
				method: 'POST',
				headers: { authorization: bearer, 'content-length': '0' },
				body
			}),
			url: notificationUrl,
			platform: notifyPlatform
		} as never);
	assert.equal((await streamed('')).status, 204);
	await assert.rejects(
		Promise.resolve().then(() => streamed('unexpected')),
		{ status: 400 }
	);
	assert.equal(notifications.length, 2);
	const [published] = notifications as { branch: string; payload: Record<string, unknown> }[];
	assert.equal(published.branch, 'samarinda');
	assert.deepEqual(published.payload, {
		branch_id: 'samarinda',
		table: 'web_orders',
		action: 'sync',
		changed_at: published.payload.changed_at
	});
	const callMenu = async (outlet: string, authorization?: string, binding = menuPlatform) =>
		MenuGet({
			request: new Request(`https://pos.test/api/public/menu?outlet=${outlet}`, {
				headers: authorization ? { authorization } : {}
			}),
			url: new URL(`https://pos.test/api/public/menu?outlet=${outlet}`),
			platform: binding
		} as never);
	await assert.rejects(callMenu('juanda'), { status: 401 });
	await assert.rejects(callMenu('juanda', 'Bearer salah-salah'), { status: 401 });
	await assert.rejects(callMenu('outlet-asing', `Bearer ${TOKEN}`), { status: 404 });
	await assert.rejects(callMenu('juanda', `Bearer ${TOKEN}`, { env: {} } as App.Platform), {
		status: 503
	});
	for (const [outlet, productId] of [
		['juanda', 'p-m1'],
		['merah-delima', 'p-m3'],
		['kutilang', 'p-m5']
	]) {
		const response = await callMenu(outlet, `Bearer ${TOKEN}`);
		assert.equal(response.status, 200);
		const result = (await response.json()) as Awaited<ReturnType<typeof loadPublicMenu>>;
		assert.equal(result.outletId, outlet);
		assert.ok(result.items.some((item) => item.id === productId));
	}
	assert.deepEqual(await listWebOrdersForBranch(menuPlatform, samarinda), {
		enabled: false,
		unavailable: false,
		orders: []
	});

	const acceptOptions = (target: App.Platform) => (order: Record<string, unknown>) =>
		acceptWebOrder(target, samarinda, session, String(order.id), fakeWeb([order]));
	await seedWebOrderOptions(db);
	const optionsMenu = await loadPublicMenu(platform, 'juanda');
	assert.deepEqual(optionsMenu.items.find(({ id }) => id === 'p-options')?.addOns, [
		{ id: 'web-jelly', name: 'Jelly', price: 2000 },
		{ id: 'web-milk', name: 'Susu', price: 1000 }
	]);
	await checkWebOrderOptions('ZT-OPT222', acceptOptions(platform));
	await checkWebOptionsD1(db);

	const { policy: ignoredPolicy } = await writeStockPolicy(db, samarinda, {
		mode: 'ignored',
		expectedRevision: 0,
		actor: session,
		now: '2026-12-01T00:00:00.000Z'
	});
	const dbPolicyMenu = await loadPublicMenu(menuPlatform, 'juanda');
	assert.equal(dbPolicyMenu.items.find((item) => item.id === 'p-last')?.availableQty, undefined);
	assert.ok(dbPolicyMenu.items.find((item) => item.id === 'p-resep')?.available);

	// Once a branch is fenced, POS must use the durable coordinator even before D1 projection.
	await db.prepare("INSERT INTO kiosk_shift_cutover (cabang_id) VALUES ('samarinda')").run();
	let coordinatorMode: 'tracked' | 'ignored' = 'tracked';
	const coordinatedPlatform = {
		env: {
			...menuPlatform.env,
			REALTIME_HUB: {
				idFromName(name: string) {
					assert.equal(name, 'cashier:samarinda');
					return name;
				},
				get() {
					return {
						fetch: async (request: Request) => {
							assert.equal(new URL(request.url).pathname, '/owner/stock-policy');
							assert.deepEqual(await request.json(), { branch: 'samarinda' });
							return Response.json({ policy: { ...ignoredPolicy, mode: coordinatorMode } });
						}
					};
				}
			}
		}
	} as unknown as App.Platform;
	assert.equal(
		(await loadPublicMenu(coordinatedPlatform, 'juanda')).items.find((item) => item.id === 'p-m1')
			?.available,
		false
	);
	coordinatorMode = 'ignored';
	assert.ok(
		(await loadPublicMenu(coordinatedPlatform, 'juanda')).items.find((item) => item.id === 'p-m1')
			?.available
	);
	await assert.rejects(callMenu('juanda', `Bearer ${TOKEN}`), { status: 503 });

	const webKiosk = fakeWeb([
		{
			...outletOrder('ZT-KSK222'),
			items: [
				{
					menuItemId: 'm1',
					posProductId: 'p-web',
					name: 'Nama sebelum diganti',
					qty: 1,
					unitPrice: 15000
				}
			]
		},
		webOrder('ZT-REJ333'),
		webOrder('ZT-OTH222', { outletId: 'merah-delima' })
	]);
	let kioskRecorded = false;
	const kioskRejected = new Set<string>();
	let commits = 0;
	const pendingSyncs: Promise<unknown>[] = [];
	const routed = {
		context: {
			waitUntil: (promise: Promise<unknown>) => {
				pendingSyncs.push(promise);
			}
		},
		env: {
			...env,
			REALTIME_HUB: {
				idFromName: (name: string) => {
					assert.equal(name, 'cashier:samarinda');
					return name;
				},
				get: () => ({
					fetch: async (request: Request) => {
						assert.equal(request.url, 'https://cashier.internal/web-order/command');
						const { branch, input } = (await request.json()) as {
							branch: string;
							input: {
								action: string;
								orderId: string;
								actorId?: string;
								total?: number;
								lines?: unknown[];
							};
						};
						assert.equal(branch, 'samarinda');
						if (input.orderId.startsWith('ZT-GRP')) assert.equal(input.action, 'inspect');
						if (input.orderId === 'ZT-REJ333') {
							if (input.action === 'reject') {
								kioskRejected.add(input.orderId);
								return Response.json({ status: 'rejected' });
							}
							return Response.json({
								status: kioskRejected.has(input.orderId) ? 'rejected' : 'waiting'
							});
						}
						if (input.orderId !== 'ZT-KSK222') return Response.json({ status: 'waiting' });
						if (kioskRecorded) return Response.json({ status: 'replayed', orderNumber: 7 });
						if (input.action === 'inspect') return Response.json({ status: 'waiting' });
						assert.equal(input.action, 'accept');
						assert.equal(input.actorId, session.userId);
						assert.equal(input.total, 15000);
						assert.equal(input.lines?.length, 1);
						assert.equal((input.lines?.[0] as { productId?: string })?.productId, 'p-web');
						kioskRecorded = true;
						commits++;
						return Response.json({ status: 'recorded', orderNumber: 7 });
					}
				})
			}
		}
	} as unknown as App.Platform;
	const groups = fakeWeb([group, groupOrder('ZT-GRP333')]);
	const groupDeps = { fetchImpl: groups.fetchImpl };
	assert.deepEqual(
		(await listWebOrdersForBranch(routed, samarinda, groupDeps)).orders.map((order) => order.state),
		['PENDING_APPROVAL', 'PENDING_APPROVAL']
	);
	await assert.rejects(acceptWebOrder(routed, samarinda, session, group.id, groupDeps), {
		status: 409
	});
	await assert.rejects(rejectWebOrder(routed, samarinda, group.id, groupDeps), { status: 409 });
	assert.deepEqual(groups.calls, []);
	await assert.rejects(
		reviewGroupOrder(routed, samarinda, group.id, 'APPROVED', {
			fetchImpl: () => Promise.resolve(new Response(null, { status: 503 }))
		}),
		{ status: 502 }
	);
	assert.equal(groups.orders.get(group.id)?.state, 'PENDING_APPROVAL');
	await reviewGroupOrder(routed, samarinda, group.id, 'APPROVED', groupDeps);
	await assert.rejects(reviewGroupOrder(routed, samarinda, group.id, 'REJECTED', groupDeps), {
		status: 409
	});
	await reviewGroupOrder(routed, samarinda, 'ZT-GRP333', 'REJECTED', groupDeps);
	assert.equal(groups.orders.get(group.id)?.state, 'AWAITING_PAYMENT');
	assert.equal(groups.orders.get('ZT-GRP333')?.state, 'CANCELLED');
	assert.equal((await listWebOrdersForBranch(routed, samarinda, groupDeps)).orders.length, 0);
	assert.equal(commits, 0);
	assert.equal(kioskRejected.size, 0);
	groups.orders.get(group.id)!.state = 'PAID';
	assert.deepEqual(
		(await listWebOrdersForBranch(routed, samarinda, groupDeps)).orders[0]?.group,
		group.group
	);

	const beforeKiosk = await listWebOrdersForBranch(routed, samarinda, {
		fetchImpl: webKiosk.fetchImpl
	});
	assert.deepEqual(
		beforeKiosk.orders.map(({ id }) => id),
		['ZT-KSK222', 'ZT-REJ333']
	);
	assert.equal(beforeKiosk.orders[0]?.channel, 'KIOSK');
	await assert.rejects(
		acceptWebOrder(routed, samarinda, session, 'ZT-KSK222', { fetchImpl: webKiosk.fetchImpl }),
		{ status: 409 }
	);
	assert.equal(commits, 0);
	const disconnected = await acceptWebOrder(routed, samarinda, session, 'ZT-KSK222', {
		verifiedKioskPayTotal: 15000,
		fetchImpl: async (input, init) =>
			init?.method === 'POST'
				? new Response(null, { status: 503 })
				: webKiosk.fetchImpl(input, init)
	});
	assert.deepEqual(disconnected, { nomor_harian: 7, idempotent: false, webSynced: false });
	// While web still shows ZT-KSK222 awaiting cashier (sync failed), rejecting must fail 409 via DO.
	await assert.rejects(
		rejectWebOrder(routed, samarinda, 'ZT-KSK222', { fetchImpl: webKiosk.fetchImpl }),
		(error: unknown) => error instanceof WebOrderError && error.status === 409
	);
	// Reject succeeds in DO, then web HTTP sync fails transiently: polling must reconcile CANCELLED.
	await assert.rejects(
		rejectWebOrder(routed, samarinda, 'ZT-REJ333', {
			fetchImpl: async (input, init) =>
				init?.method === 'POST'
					? new Response(null, { status: 503 })
					: webKiosk.fetchImpl(input, init)
		}),
		(error: unknown) => error instanceof WebOrderError && error.status === 502
	);
	assert.equal(webKiosk.orders.get('ZT-REJ333')?.state, 'AWAITING_CASHIER');
	const afterDisconnectList = await listWebOrdersForBranch(routed, samarinda, {
		fetchImpl: webKiosk.fetchImpl
	});
	assert.deepEqual(
		afterDisconnectList.orders,
		[],
		'DO committed/rejected orders hidden from waiting'
	);
	await Promise.all(pendingSyncs);
	assert.equal(webKiosk.orders.get('ZT-REJ333')?.state, 'CANCELLED');
	assert.equal(webKiosk.orders.get('ZT-KSK222')?.state, 'PREPARING');
	assert.equal(webKiosk.orders.get('ZT-KSK222')?.queueNumber, 7);
	const recovered = await acceptWebOrder(routed, samarinda, kasirSession, 'ZT-KSK222', {
		fetchImpl: webKiosk.fetchImpl
	});
	assert.deepEqual(recovered, { nomor_harian: 7, idempotent: true, webSynced: true });
	assert.equal(commits, 1);
	// A missed PREPARING update must not strand the customer at CONFIRMED.
	const webSnapshot = webKiosk.orders.get('ZT-KSK222')!;
	webSnapshot.state = 'CONFIRMED';
	await syncWebOrderProgress(routed, samarinda, 'kiosk:web:ZT-KSK222', 'done', {
		fetchImpl: webKiosk.fetchImpl
	});
	assert.equal(webKiosk.orders.get('ZT-KSK222')?.state, 'READY');
	assert.equal(
		await db
			.prepare(
				"SELECT COUNT(*) AS n FROM buku_kas WHERE cabang_id='samarinda' AND idempotency_key IN ('web-ZT-KSK222','kiosk:web:ZT-KSK222')"
			)
			.first('n'),
		0,
		'no fallback D1 checkout'
	);

	await runRealKioskAndContractChecks({
		db,
		env,
		platform,
		samarinda,
		session,
		concOther,
		token: TOKEN,
		fakeWeb,
		webOrder,
		acceptOptions
	});
}
