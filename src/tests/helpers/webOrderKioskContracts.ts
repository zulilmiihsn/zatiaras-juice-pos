import assert from 'node:assert/strict';
import { NATIVE_PUSH_HOST } from '../../lib/server/nativeAndroidPush';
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
import { POST as notify } from '../../routes/api/public/web-orders/notify/+server';
import type { createKioskHarness } from './webOrderKioskHarness';
import type { KioskCheckContext } from './webOrderKioskContext';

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

export async function checkKioskContracts(
	{ platform, samarinda, session, token, fakeWeb, webOrder }: KioskCheckContext,
	{
		seedRealKiosk,
		kioskWebItem
	}: Pick<ReturnType<typeof createKioskHarness>, 'seedRealKiosk' | 'kioskWebItem'>
) {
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
