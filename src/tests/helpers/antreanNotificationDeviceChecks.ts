import assert from 'node:assert/strict';
import { deviceById, eventHead } from '../../lib/server/orderNotifications/repository';
import {
	acknowledgeNotifications,
	listNotifications,
	registerNotificationDevice,
	resolveCheckoutNotificationOrigin,
	revokeNotificationSession
} from '../../lib/server/orderNotifications/useCase';
import {
	notificationConfig,
	sendWebPush,
	validateSubscription
} from '../../lib/server/orderNotifications/webPush';
import { GET as feedGet } from '../../routes/api/antrean/notifikasi/+server';
import {
	POST as devicePost,
	DELETE as deviceDelete
} from '../../routes/api/antrean/notifikasi/perangkat/+server';
import { POST as ackPost } from '../../routes/api/antrean/notifikasi/ack/+server';
import { GET as configGet } from '../../routes/api/antrean/notifikasi/config/+server';
import type { OrderPushMessage } from '../../lib/types/orderNotifications';
import {
	db,
	remote,
	branch,
	other,
	encode,
	env,
	subscription,
	identity,
	session,
	seedSession,
	reset,
	seedOrder,
	register,
	status,
	event
} from './antreanNotificationFixture';

export async function checkNotificationDevices() {
	// Real cryptographic readiness rejects an invalid/mismatched pair and unsafe subscription endpoints/points.
	assert.deepEqual(await notificationConfig({}), {
		push_configured: false,
		vapid_public_key: null
	});
	assert.equal((await notificationConfig(env)).push_configured, true);
	// A device can reuse its identity after changing branches without sharing cursors or sessions.
	const localSamarinda = {
		...env,
		BRANCH_ACCOUNT_MODE: 'backend',
		BRANCH_ACCOUNT_IDENTITY: 'samarinda',
		DB_BALIKPAPAN_GROUP: undefined
	};
	const localBalikpapan = {
		...env,
		BRANCH_ACCOUNT_MODE: 'backend' as const,
		BRANCH_ACCOUNT_IDENTITY: 'balikpapan' as const,
		DB_SAMARINDA_GROUP: undefined
	};
	const moving = identity(901);
	const oldSession = session(901);
	const newSession = session(901, 'balikpapan');
	assert.equal((await notificationConfig(localBalikpapan)).push_configured, false);
	await assert.rejects(
		() =>
			registerNotificationDevice(localBalikpapan, other, newSession, {
				...moving,
				sound_enabled: true,
				subscription
			}),
		{ status: 503 }
	);
	await registerNotificationDevice(localSamarinda, branch, oldSession, {
		...moving,
		sound_enabled: true
	});
	await registerNotificationDevice(localBalikpapan, other, newSession, {
		...moving,
		sound_enabled: true
	});
	assert.equal((await deviceById(localBalikpapan, moving.device_id))?.session_id, newSession.id);
	assert.equal((await deviceById(localSamarinda, moving.device_id))?.session_id, oldSession.id);
	await assert.rejects(
		() => listNotifications(localBalikpapan, other, oldSession, moving, 0, 100),
		{ status: 403 }
	);
	assert.deepEqual(
		(await listNotifications(localBalikpapan, other, newSession, moving, 0, 100)).items,
		[]
	);
	await revokeNotificationSession({ env: localBalikpapan }, other, newSession.id);
	assert.equal((await deviceById(localBalikpapan, moving.device_id))?.active, 0);
	assert.equal((await deviceById(localSamarinda, moving.device_id))?.active, 1);
	await db
		.prepare('DELETE FROM antrean_notification_devices WHERE device_id=? AND cabang_id=?')
		.bind(moving.device_id, branch)
		.run();
	await remote
		.prepare('DELETE FROM antrean_notification_devices WHERE device_id=? AND cabang_id=?')
		.bind(moving.device_id, other)
		.run();
	const mismatched = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
		'sign',
		'verify'
	]);
	const wrong = await crypto.subtle.exportKey('jwk', mismatched.privateKey);
	assert.equal(
		(await notificationConfig({ ...env, VAPID_PRIVATE_KEY: wrong.d })).push_configured,
		false
	);
	assert.deepEqual(await notificationConfig({ ...env, VAPID_SUBJECT: 'http://localhost' }), {
		push_configured: false,
		vapid_public_key: null
	});
	for (const endpoint of [
		'http://fcm.googleapis.com/a',
		'https://127.0.0.1/a',
		'https://fcm.googleapis.com.attacker.invalid/a',
		'https://user@fcm.googleapis.com/a',
		'https://fcm.googleapis.com:8443/a'
	]) {
		await assert.rejects(validateSubscription({ ...subscription, endpoint }));
	}
	await assert.rejects(
		validateSubscription({
			...subscription,
			keys: { ...subscription.keys, p256dh: encode(new Uint8Array(65).fill(4)) }
		})
	);
	await assert.rejects(
		validateSubscription({
			...subscription,
			keys: { ...subscription.keys, auth: encode(new Uint8Array(17)) }
		})
	);
	const oldFetch = globalThis.fetch;
	const pushMessage: OrderPushMessage = {
		version: 1,
		type: 'order_created',
		branch,
		user_id: 'u',
		device_id: identity(1).device_id,
		sequence: 1,
		event_id: 'generic-event',
		order_id: 'generic-order',
		origin_device_id: null,
		sound_enabled: false
	};
	try {
		let providerCalls = 0;
		globalThis.fetch = async () => {
			providerCalls++;
			return Response.redirect('https://attacker.invalid/target', 302);
		};
		await assert.rejects(sendWebPush(env, subscription, pushMessage));
		assert.equal(providerCalls, 1);
	} finally {
		globalThis.fetch = oldFetch;
	}

	// Auth and branch rejection happen before any database dependency; body cannot select another branch.
	for (const role of ['tamu']) {
		for (const handler of [feedGet, configGet, devicePost, deviceDelete, ackPost]) {
			const method =
				handler === feedGet || handler === configGet
					? 'GET'
					: handler === deviceDelete
						? 'DELETE'
						: 'POST';
			const input = event(
				method,
				'/api/antrean/notifikasi',
				{ ...session(1), role },
				method === 'GET' ? undefined : {}
			);
			input.platform = { env: {} } as typeof input.platform;
			await status(() => handler(input as never), 403);
		}
	}
	await status(() => configGet(event('GET', '/api/antrean/notifikasi/config', null) as never), 401);
	await status(
		() =>
			configGet(
				event('GET', '/api/antrean/notifikasi/config?branch=balikpapan', session(1)) as never
			),
		403
	);
	await status(
		() =>
			devicePost(
				event('POST', '/api/antrean/notifikasi/perangkat', session(1), {
					...identity(1),
					sound_enabled: 'yes'
				}) as never
			),
		400
	);

	const interruptedRequest = event('POST', '/api/antrean/notifikasi/perangkat', session(1));
	const interruptedBody = {
		method: 'POST',
		duplex: 'half',
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"device_id":'));
			},
			pull(controller) {
				controller.error(new Error('connection reset'));
			}
		})
	};
	interruptedRequest.request = new Request(interruptedRequest.url, interruptedBody);
	interruptedRequest.platform = { env: {} } as typeof interruptedRequest.platform;
	await status(() => devicePost(interruptedRequest as never), 400);

	// A native subscription cannot target two logical identities, even if both callers own their IDs.
	await reset();
	await register(1, { push: true });
	const competing = await register(2);
	const existingEndpoint = JSON.parse(
		(await deviceById(env, identity(1).device_id))!.subscription!
	);
	await status(
		() =>
			registerNotificationDevice(env, branch, competing, {
				...identity(2),
				sound_enabled: true,
				subscription: existingEndpoint
			}),
		409
	);
	assert.equal((await deviceById(env, identity(2).device_id))!.subscription, null);
	await db
		.prepare('UPDATE antrean_notification_devices SET expires_at=0 WHERE device_id=?')
		.bind(identity(1).device_id)
		.run();
	const recovered = await registerNotificationDevice(env, branch, competing, {
		...identity(2),
		sound_enabled: true,
		subscription: existingEndpoint
	});
	assert.equal(recovered.push_active, true);
	assert.equal((await deviceById(env, identity(1).device_id))!.active, 0);
	const nextRecipient = await register(3);
	await registerNotificationDevice(env, branch, competing, {
		...identity(2),
		sound_enabled: true,
		subscription: null
	});
	const competingClaims = await Promise.allSettled([
		registerNotificationDevice(env, branch, competing, {
			...identity(2),
			sound_enabled: true,
			subscription: existingEndpoint
		}),
		registerNotificationDevice(env, branch, nextRecipient, {
			...identity(3),
			sound_enabled: true,
			subscription: existingEndpoint
		})
	]);
	assert.equal(competingClaims.filter((result) => result.status === 'fulfilled').length, 1);
	const rejected = competingClaims.find((result) => result.status === 'rejected');
	assert.ok(rejected?.status === 'rejected');
	assert.equal(rejected.reason.status, 409);

	// Initial enable has no history. Two-event burst replays page-by-page, including completed/archive cancellation metadata.
	await reset();
	await seedOrder('historical');
	const viewer = await register(1);
	const baseline = (await deviceById(env, identity(1).device_id))!.baseline_cursor;
	assert.equal(baseline, await eventHead(db, branch));
	const one = await seedOrder('burst-one');
	const two = await seedOrder('burst-two');
	await seedOrder('other-branch', null, remote, other);
	const page1 = await listNotifications(env, branch, viewer, identity(1), 0, 1);
	assert.deepEqual(
		page1.items.map((row) => [row.order_id, row.sequence]),
		[['bk-burst-one', one]]
	);
	assert.equal(page1.has_more, true);
	const page2 = await listNotifications(env, branch, viewer, identity(1), page1.next_cursor, 1);
	assert.deepEqual(
		page2.items.map((row) => [row.order_id, row.sequence]),
		[['bk-burst-two', two]]
	);
	assert.equal(page2.has_more, false);
	await db
		.prepare(
			"UPDATE buku_kas SET preparation_state='done',preparation_completed_at=?,preparation_completed_by=? WHERE cabang_id=? AND id=?"
		)
		.bind('2026-10-04T02:00:00.000Z', viewer.userId, branch, 'bk-burst-one')
		.run();
	await db
		.prepare('DELETE FROM buku_kas WHERE cabang_id=? AND id=?')
		.bind(branch, 'bk-burst-two')
		.run();
	assert.deepEqual(
		(await listNotifications(env, branch, viewer, identity(1), baseline, 100)).items.map(
			(row) => row.is_pending
		),
		[false, false]
	);
	await status(() => listNotifications(env, other, viewer, identity(1), 0, 100), 403);
	await status(
		() =>
			listNotifications(
				env,
				branch,
				viewer,
				{ ...identity(1), device_token: identity(2).device_token },
				0,
				100
			),
		403
	);
	await status(
		() =>
			registerNotificationDevice(env, branch, viewer, {
				...identity(1),
				device_token: identity(2).device_token,
				sound_enabled: true
			}),
		403
	);
	await acknowledgeNotifications(env, branch, viewer, {
		...identity(1),
		cursor: two,
		kind: 'seen'
	});
	await acknowledgeNotifications(env, branch, viewer, {
		...identity(1),
		cursor: one,
		kind: 'seen'
	});
	assert.equal((await deviceById(env, identity(1).device_id))!.seen_cursor, two);
	await status(
		() =>
			acknowledgeNotifications(env, branch, viewer, {
				...identity(1),
				cursor: two + 100,
				kind: 'seen'
			}),
		400
	);

	// Global ownership survives rebind across shards; exactly one current context, same-context refresh keeps unseen state.
	await reset();
	const original = await register(1, { push: true });
	const unseen = await seedOrder('refresh-unseen');
	const previous = (await deviceById(env, identity(1).device_id))!;
	const refreshed = { ...original, id: 'samarinda.notification-refresh' };
	await seedSession(refreshed);
	const refreshResult = await registerNotificationDevice(env, branch, refreshed, {
		...identity(1),
		sound_enabled: false
	});
	assert.equal(refreshResult.baseline_cursor, previous.baseline_cursor);
	assert.equal(refreshResult.acknowledged_cursor, previous.seen_cursor);
	assert.equal(refreshResult.push_active, true);
	assert.equal(
		(await listNotifications(env, branch, refreshed, identity(1), 0, 100)).items[0].sequence,
		unseen
	);
	await db
		.prepare('UPDATE antrean_notification_devices SET expires_at=0 WHERE device_id=?')
		.bind(identity(1).device_id)
		.run();
	const afterExpiry = await registerNotificationDevice(env, branch, refreshed, {
		...identity(1),
		sound_enabled: false
	});
	assert.equal(afterExpiry.baseline_cursor, unseen);
	assert.equal(afterExpiry.acknowledged_cursor, unseen);
	assert.equal(afterExpiry.push_active, false);
	assert.notEqual((await deviceById(env, identity(1).device_id))!.context_id, previous.context_id);
	const rebound = session(2, 'balikpapan');
	await seedSession(rebound, remote);
	await seedOrder('rebind-old', null, remote, other);
	await registerNotificationDevice(env, other, rebound, { ...identity(1), sound_enabled: true });
	const owned = (await deviceById(env, identity(1).device_id))!;
	assert.equal(owned.cabang_id, 'balikpapan');
	assert.notEqual(owned.context_id, previous.context_id);
	assert.equal(owned.subscription, null);
	assert.equal(owned.baseline_cursor, await eventHead(remote, other));
	await status(() => listNotifications(env, branch, refreshed, identity(1), 0, 100), 403);
	assert.equal(
		(
			await resolveCheckoutNotificationOrigin(
				env,
				branch,
				original,
				identity(1).device_id,
				identity(1).device_token
			)
		).originDeviceId,
		null
	);
	await Promise.all([
		registerNotificationDevice(env, branch, refreshed, { ...identity(1), sound_enabled: true }),
		registerNotificationDevice(env, other, rebound, { ...identity(1), sound_enabled: true })
	]);
	const active = (
		await db
			.prepare(
				'SELECT cabang_id,context_id FROM antrean_notification_devices WHERE device_id=? AND active=1'
			)
			.bind(identity(1).device_id)
			.all()
	).results;
	assert.equal(active.length, 1);
	assert.ok(['samarinda', 'balikpapan'].includes(String(active[0].cabang_id)));
}
