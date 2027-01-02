import assert from 'node:assert/strict';
import { NATIVE_PUSH_HOST, StageAndroidPushRegistry } from '../lib/server/nativeAndroidPush';
import { checkNotificationDevices } from './helpers/antreanNotificationDeviceChecks';
import { checkNotificationCheckout } from './helpers/antreanNotificationCheckoutChecks';
import { checkNotificationDelivery } from './helpers/antreanNotificationDeliveryChecks';
import { first, second, now, realNow } from './helpers/antreanNotificationFixture';

async function checkNativePushRedirects() {
	const { privateKey } = await crypto.subtle.generateKey(
		{
			name: 'RSASSA-PKCS1-v1_5',
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: 'SHA-256'
		},
		true,
		['sign', 'verify']
	);
	const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', privateKey)).toString('base64');
	const oauth = 'https://oauth2.googleapis.com/token';
	const project = 'zatiaraspos-staging';
	const rows = new Map<string, unknown>();
	let delivery: Promise<unknown> | undefined;
	const storage = {
		get: async (key: string) => rows.get(key),
		put: async (key: string, value: unknown) => rows.set(key, value),
		list: async ({ prefix }: { prefix: string }) =>
			new Map([...rows].filter(([key]) => key.startsWith(prefix))),
		getAlarm: async () => now + 60_000,
		setAlarm: async () => undefined,
		transaction: async (work: (tx: unknown) => Promise<unknown>) => work(storage)
	};
	const registry = new StageAndroidPushRegistry(
		{
			storage,
			waitUntil: (task: Promise<unknown>) => {
				delivery = task;
			}
		} as never,
		{
			NATIVE_ANDROID_PUSH_MODE: 'staging',
			NATIVE_ANDROID_PUSH_HOST: NATIVE_PUSH_HOST,
			BRANCH_PUBLIC_ORIGIN: `https://${NATIVE_PUSH_HOST}`,
			BRANCH_ACCOUNT_MODE: 'backend',
			BRANCH_ACCOUNT_IDENTITY: 'samarinda',
			NATIVE_ANDROID_FCM_PROJECT_ID: project,
			NATIVE_ANDROID_FCM_CREDENTIALS: JSON.stringify({
				type: 'service_account',
				project_id: project,
				client_email: `fixture@${project}.iam.gserviceaccount.com`,
				token_uri: oauth,
				private_key: `-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----`
			})
		}
	);
	const request = (path: string, body: unknown) =>
		registry.fetch(
			new Request(`https://native-push.internal/${path}`, {
				method: 'POST',
				body: JSON.stringify(body)
			})
		);
	const registered = await request('register', {
		session: 'fixture-session',
		actor: 'fixture-actor',
		token: 'test-device-token-12345',
		binding: '12345678-1234-1234-1234-123456789abc',
		expires: now + 60_000
	});
	assert.equal(registered.status, 200);
	const redirects: Array<[string, RequestRedirect | undefined]> = [];
	let redirectAuth = true;
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (input, options) => {
		const url = String(input);
		redirects.push([url, options?.redirect]);
		if (url === oauth && !redirectAuth)
			return Response.json({ access_token: 'fixture-access', expires_in: 3600 });
		return Response.json(
			{ access_token: 'untrusted-redirect-body', expires_in: 3600 },
			{ status: 302, headers: { location: 'https://redirect.invalid/' } }
		);
	};
	try {
		assert.equal((await request('event', { id: 'oauth-redirect' })).status, 202);
		await delivery;
		assert.deepEqual(redirects, [[oauth, 'manual']], 'native OAuth rejects redirects');
		redirectAuth = false;
		assert.equal((await request('event', { id: 'fcm-redirect' })).status, 202);
		await delivery;
		assert.deepEqual(
			redirects.slice(1),
			[
				[oauth, 'manual'],
				[`https://fcm.googleapis.com/v1/projects/${project}/messages:send`, 'manual']
			],
			'native FCM rejects redirects'
		);
		assert.equal([...rows.keys()].filter((key) => key.startsWith('device:')).length, 1);
	} finally {
		globalThis.fetch = realFetch;
	}
}

Date.now = () => now;
try {
	await checkNotificationDevices();
	await checkNotificationCheckout();
	await checkNotificationDelivery();
	await checkNativePushRedirects();
	console.log(
		`Antrean notification backend: crypto, role/tenant/ownership, actual checkout atomicity, replay, recipient suppression, durable retries/leases/ack-crash passed (${process.argv.includes('--d1') ? 'workerd D1' : 'SQLite'}).`
	);
} finally {
	Date.now = realNow;
	try {
		await second.close();
	} finally {
		await first.close();
	}
}
