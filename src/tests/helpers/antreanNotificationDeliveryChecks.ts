import assert from 'node:assert/strict';
import { deviceById } from '../../lib/server/orderNotifications/repository';
import {
	acknowledgeNotifications,
	registerNotificationDevice
} from '../../lib/server/orderNotifications/useCase';
import { dispatchOrderNotifications } from '../../lib/server/orderNotifications/delivery';
import {
	POST as devicePost,
	DELETE as deviceDelete
} from '../../routes/api/antrean/notifikasi/perangkat/+server';
import {
	db,
	remote,
	branch,
	other,
	now,
	env,
	subscription,
	identity,
	session,
	seedSession,
	reset,
	seedOrder,
	register,
	status,
	event,
	deliveries
} from './antreanNotificationFixture';

export async function checkNotificationDelivery() {
	// 404/410 remove only the matching subscription. Retryable provider outcomes survive process restarts and are bounded.
	for (const providerStatus of [404, 410, 429, 503]) {
		await reset();
		await register(1, { push: true });
		await seedOrder(`provider-${providerStatus}`);
		let sends = 0;
		await dispatchOrderNotifications(env, branch, {
			now,
			send: async () => {
				sends++;
				return new Response(null, {
					status: providerStatus,
					headers: providerStatus === 429 ? { 'Retry-After': '120' } : {}
				});
			}
		});
		const delivery = (await deliveries())[0];
		assert.equal(sends, 1);
		if (providerStatus === 404 || providerStatus === 410) {
			assert.equal(delivery.state, 'cancelled');
			assert.equal((await deviceById(env, identity(1).device_id))!.subscription, null);
		} else {
			assert.equal(delivery.state, 'pending');
			assert.equal(delivery.attempts, 1);
			assert.equal(delivery.next_attempt_at, now + (providerStatus === 429 ? 120000 : 30000));
			await dispatchOrderNotifications(env, branch, {
				now: delivery.next_attempt_at - 1,
				send: async () => {
					sends++;
					return new Response(null, { status: 201 });
				}
			});
			assert.equal(sends, 1);
			await dispatchOrderNotifications(env, branch, {
				now: delivery.next_attempt_at,
				send: async () => {
					sends++;
					return new Response(null, { status: 201 });
				}
			});
			assert.equal((await deliveries())[0].state, 'sent');
			assert.equal(sends, 2);
		}
	}
	await reset();
	await register(1, { push: true });
	await seedOrder('unknown-provider');
	for (let attempt = 1; attempt <= 8; attempt++) {
		const time = attempt === 1 ? now : (await deliveries())[0].next_attempt_at;
		await dispatchOrderNotifications(env, branch, {
			now: time,
			send: async () => {
				throw new Error('unknown provider outcome');
			}
		});
		assert.equal((await deliveries())[0].attempts, attempt);
	}
	assert.equal((await deliveries())[0].state, 'failed');
	await dispatchOrderNotifications(env, branch, {
		now: now + 20000000,
		send: async () => {
			assert.fail('bounded retries exceeded');
		}
	});
	assert.equal((await deliveries())[0].attempts, 8);

	await reset();
	const expiredDevice = await register(1, { push: true });
	await seedOrder('session-expired');
	await db
		.prepare('UPDATE auth_sessions SET expires_at=? WHERE cabang_id=? AND id=?')
		.bind(now, branch, expiredDevice.id)
		.run();
	await dispatchOrderNotifications(env, branch, {
		now,
		send: async () => {
			assert.fail('expired session received push');
		}
	});
	assert.equal((await deliveries())[0].state, 'cancelled');
	await reset();
	await register(1, { push: true });
	await seedOrder('malformed-subscription');
	await db
		.prepare('UPDATE antrean_notification_devices SET subscription=? WHERE device_id=?')
		.bind('{malformed', identity(1).device_id)
		.run();
	await dispatchOrderNotifications(env, branch, {
		now,
		send: async () => {
			assert.fail('malformed subscription sent');
		}
	});
	assert.equal((await deliveries())[0].state, 'pending');
	assert.equal((await deliveries())[0].attempts, 1);

	// Failed deliveries are cancelled after seen, completion, archive or rebind rather than retried on stale context.
	for (const cancellation of ['seen', 'completed', 'archived', 'rebound', 'role']) {
		await reset();
		const current = await register(1, { push: true });
		const head = await seedOrder(`cancel-${cancellation}`);
		await dispatchOrderNotifications(env, branch, {
			now,
			send: async () => new Response(null, { status: 503 })
		});
		if (cancellation === 'seen')
			await acknowledgeNotifications(env, branch, current, {
				...identity(1),
				cursor: head,
				kind: 'seen'
			});
		if (cancellation === 'completed')
			await db
				.prepare(
					"UPDATE buku_kas SET preparation_state='done',preparation_completed_at=?,preparation_completed_by=? WHERE cabang_id=? AND id=?"
				)
				.bind('2026-10-04T02:00:00.000Z', current.userId, branch, `bk-cancel-${cancellation}`)
				.run();
		if (cancellation === 'archived')
			await db
				.prepare('DELETE FROM buku_kas WHERE cabang_id=? AND id=?')
				.bind(branch, `bk-cancel-${cancellation}`)
				.run();
		if (cancellation === 'rebound') {
			const next = session(2, 'balikpapan');
			await seedSession(next, remote);
			await registerNotificationDevice(env, other, next, {
				...identity(1),
				sound_enabled: true,
				subscription
			});
		}
		if (cancellation === 'role')
			await db
				.prepare("UPDATE profil SET role='tamu' WHERE cabang_id=? AND id=?")
				.bind(branch, current.userId)
				.run();
		await dispatchOrderNotifications(env, branch, {
			now: now + 30000,
			send: async () => {
				assert.fail(`sent after ${cancellation}`);
			}
		});
		assert.equal((await deliveries())[0].state, 'cancelled');
	}

	// Atomic claim prevents concurrent relays from sending the same recipient/event while its lease is valid.
	await reset();
	await register(1, { push: true });
	await seedOrder('concurrent-relay');
	let release!: () => void, started!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const sending = new Promise<void>((resolve) => {
		started = resolve;
	});
	let calls = 0;
	const run = dispatchOrderNotifications(env, branch, {
		now,
		send: async () => {
			calls++;
			started();
			await gate;
			return new Response(null, { status: 201 });
		}
	});
	await sending;
	await dispatchOrderNotifications(env, branch, {
		now,
		send: async () => {
			calls++;
			return new Response(null, { status: 201 });
		}
	});
	assert.equal(calls, 1);
	release();
	await run;
	assert.equal((await deliveries())[0].state, 'sent');

	// A slow first provider request must not give the next recipient an already-expired lease or stale retry deadline.
	await reset();
	await register(1, { push: true });
	await register(2, { push: true });
	await seedOrder('slow-relay');
	let clock = now,
		slowCalls = 0,
		releaseSlow!: () => void,
		startSlow!: () => void;
	const slowGate = new Promise<void>((resolve) => {
		releaseSlow = resolve;
	});
	const slowStarted = new Promise<void>((resolve) => {
		startSlow = resolve;
	});
	Date.now = () => clock;
	const slowRun = dispatchOrderNotifications(env, branch, {
		send: async (_subscription, message) => {
			slowCalls++;
			if (message.device_id === identity(1).device_id) {
				clock = now + 90000;
				return new Response(null, { status: 503 });
			}
			startSlow();
			await slowGate;
			return new Response(null, { status: 201 });
		}
	});
	try {
		await slowStarted;
		const slowRows = await deliveries();
		assert.equal(
			slowRows.find((row) => row.device_id === identity(1).device_id)!.next_attempt_at,
			clock + 30000
		);
		assert.equal(
			slowRows.find((row) => row.device_id === identity(2).device_id)!.lease_until,
			clock + 60000
		);
		await dispatchOrderNotifications(env, branch, {
			send: async () => {
				slowCalls++;
				return new Response(null, { status: 201 });
			}
		});
		assert.equal(slowCalls, 2);
	} finally {
		releaseSlow();
		await slowRun;
		Date.now = () => now;
	}

	// A crash after provider success but before durable ack leaves a lease; retry keeps event_id for SW dedup.
	await reset();
	await register(1, { push: true });
	await seedOrder('ack-crash');
	await db
		.prepare(
			`CREATE TRIGGER notify_test_ack_failure BEFORE UPDATE OF state ON antrean_notification_deliveries WHEN NEW.state='sent' BEGIN SELECT RAISE(ABORT,'injected delivery ack failure'); END`
		)
		.run();
	const eventIds: string[] = [];
	try {
		await assert.rejects(
			dispatchOrderNotifications(env, branch, {
				now,
				send: async (_subscription, message) => {
					eventIds.push(message.event_id);
					return new Response(null, { status: 201 });
				}
			})
		);
		assert.equal((await deliveries())[0].state, 'leased');
	} finally {
		await db.prepare('DROP TRIGGER notify_test_ack_failure').run();
	}
	await dispatchOrderNotifications(env, branch, {
		now: now + 60001,
		send: async (_subscription, message) => {
			eventIds.push(message.event_id);
			return new Response(null, { status: 201 });
		}
	});
	assert.equal(eventIds.length, 2);
	assert.equal(eventIds[0], eventIds[1]);
	assert.equal((await deliveries())[0].state, 'sent');

	// Explicit disable leaves durable in-app registration active; route registration/delete honor ownership.
	const current = session(1);
	const response = await devicePost(
		event('POST', '/api/antrean/notifikasi/perangkat', current, {
			...identity(1),
			sound_enabled: false,
			subscription: null
		}) as never
	);
	assert.equal((await response.json()).data.push_active, false);
	assert.equal((await deviceById(env, identity(1).device_id))!.active, 1);
	await status(
		() =>
			deviceDelete(
				event('DELETE', '/api/antrean/notifikasi/perangkat', current, {
					...identity(1),
					device_token: identity(2).device_token
				}) as never
			),
		403
	);
	await deviceDelete(
		event('DELETE', '/api/antrean/notifikasi/perangkat', current, identity(1)) as never
	);
	assert.equal((await deviceById(env, identity(1).device_id))!.active, 0);
}
