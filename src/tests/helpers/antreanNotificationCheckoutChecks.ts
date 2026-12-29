import assert from 'node:assert/strict';
import { executeCheckout } from '../../lib/server/checkout/checkoutUseCase';
import { signPosPricingToken } from '../../lib/server/posPricingToken';
import { deviceById } from '../../lib/server/orderNotifications/repository';
import {
	acknowledgeNotifications,
	listNotifications,
	registerNotificationDevice,
	resolveCheckoutNotificationOrigin,
	revokeNotificationSession
} from '../../lib/server/orderNotifications/useCase';
import { dispatchOrderNotifications } from '../../lib/server/orderNotifications/delivery';
import type { OrderPushMessage } from '../../lib/types/orderNotifications';
import {
	db,
	branch,
	now,
	env,
	subscription,
	identity,
	session,
	reset,
	seedOrder,
	register,
	deliveries
} from './antreanNotificationFixture';

export async function checkNotificationCheckout() {
	// Actual checkout commits one event atomically; idempotent retry does not duplicate or modify its verified origin.
	await reset();
	const originSession = await register(1);
	await db
		.prepare(
			"INSERT INTO produk(id,cabang_id,nama,harga,stok,lacak_stok,lacak_bahan,is_active) VALUES ('notify-product','samarinda','Jus',15000,0,0,0,1)"
		)
		.run();
	const source = { product_id: 'notify-product', jumlah: 1 };
	const quote = await signPosPricingToken(env, {
		kind: 'checkout_quote',
		branch: 'samarinda',
		ttlMs: 60000,
		data: {
			items: [
				{ source, product_name: 'Jus', product_price: 15000, add_ons: [], line_total: 15000 }
			],
			total_amount: 15000,
			total_qty: 1
		}
	});
	const body = {
		idempotency_key: 'notify-real-checkout',
		metode_bayar: 'tunai',
		cash_received: 15000,
		items: [source],
		quote_token: quote,
		origin_device_id: identity(1).device_id,
		origin_device_token: identity(1).device_token
	};
	const sale = await executeCheckout({
		db,
		branch,
		session: originSession,
		platform: { env: { ...env, VAPID_PRIVATE_KEY: undefined } },
		rawBody: body
	});
	const retry = await executeCheckout({
		db,
		branch,
		session: originSession,
		platform: { env: { ...env, VAPID_PRIVATE_KEY: undefined } },
		rawBody: { ...body, origin_device_token: identity(2).device_token }
	});
	assert.equal(sale.idempotent, false);
	assert.equal(retry.idempotent, true);
	const persisted = (
		await db
			.prepare(
				'SELECT e.origin_device_id,e.buku_kas_id,b.nominal FROM antrean_notification_events e INNER JOIN buku_kas b ON b.cabang_id=e.cabang_id AND b.id=e.buku_kas_id WHERE e.cabang_id=? AND e.idempotency_key=?'
			)
			.bind(branch, body.idempotency_key)
			.all<{ origin_device_id: string; buku_kas_id: string; nominal: number }>()
	).results;
	assert.equal(persisted.length, 1);
	assert.equal(persisted[0].origin_device_id, identity(1).device_id);
	assert.equal(persisted[0].nominal, 15000);
	assert.equal(
		(await listNotifications(env, branch, originSession, identity(1), 0, 100)).items.length,
		0
	);
	// Registry failure during actual checkout preserves a private hash proof; recovery still excludes the source.
	await register(2);
	let registryFailures = 0;
	const outageDb = new Proxy(db, {
		get(target, property, receiver) {
			if (property === 'prepare')
				return (query: string) => {
					if (query.includes('FROM antrean_notification_devices WHERE device_id=?')) {
						registryFailures++;
						throw new Error('injected registry outage');
					}
					return target.prepare(query);
				};
			return Reflect.get(target, property, receiver);
		}
	});
	const outageBody = { ...body, idempotency_key: 'notify-outage-checkout' };
	const outageSale = await executeCheckout({
		db,
		branch,
		session: originSession,
		platform: { env: { ...env, DB_SAMARINDA_GROUP: outageDb, VAPID_PRIVATE_KEY: undefined } },
		rawBody: outageBody
	});
	assert.equal(outageSale.idempotent, false);
	assert.equal(registryFailures, 1);
	const deferred = await db
		.prepare(
			'SELECT origin_device_id,claimed_origin_device_id,origin_device_token_hash FROM antrean_notification_events WHERE cabang_id=? AND idempotency_key=?'
		)
		.bind(branch, outageBody.idempotency_key)
		.first<{
			origin_device_id: string | null;
			claimed_origin_device_id: string;
			origin_device_token_hash: string;
		}>();
	assert.equal(deferred!.origin_device_id, null);
	assert.equal(deferred!.claimed_origin_device_id, identity(1).device_id);
	assert.equal(
		deferred!.origin_device_token_hash,
		(await deviceById(env, identity(1).device_id))!.token_hash
	);
	assert.notEqual(deferred!.origin_device_token_hash, identity(1).device_token);
	assert.equal(
		(await listNotifications(env, branch, originSession, identity(1), 0, 100)).items.length,
		0
	);
	const receiverFeed = await listNotifications(env, branch, session(2), identity(2), 0, 100);
	assert.equal(receiverFeed.items.length, 1);
	assert.equal(receiverFeed.items[0].origin_device_id, null);
	assert.equal('origin_device_token_hash' in receiverFeed.items[0], false);
	assert.equal('claimed_origin_device_id' in receiverFeed.items[0], false);
	await registerNotificationDevice(env, branch, originSession, {
		...identity(1),
		sound_enabled: true,
		subscription: { ...subscription, endpoint: `${subscription.endpoint}/1` }
	});
	await registerNotificationDevice(env, branch, session(2), {
		...identity(2),
		sound_enabled: true,
		subscription: { ...subscription, endpoint: `${subscription.endpoint}/2` }
	});
	const outageSent: OrderPushMessage[] = [];
	await dispatchOrderNotifications(env, branch, {
		now,
		send: async (_subscription, message) => {
			outageSent.push(message);
			return new Response(null, { status: 201 });
		}
	});
	assert.deepEqual(
		outageSent.map((message) => message.device_id),
		[identity(2).device_id]
	);
	assert.equal(outageSent[0].origin_device_id, null);
	assert.equal('origin_device_token_hash' in outageSent[0], false);
	assert.equal('claimed_origin_device_id' in outageSent[0], false);
	// A forged target ID with the wrong secret cannot suppress either target feed or push.
	const spoofBody = {
		...body,
		idempotency_key: 'notify-spoof-checkout',
		origin_device_id: identity(2).device_id,
		origin_device_token: identity(99).device_token
	};
	await executeCheckout({
		db,
		branch,
		session: originSession,
		platform: { env: { ...env, VAPID_PRIVATE_KEY: undefined } },
		rawBody: spoofBody
	});
	const spoofFeed = await listNotifications(
		env,
		branch,
		session(2),
		identity(2),
		receiverFeed.next_cursor,
		100
	);
	assert.equal(spoofFeed.items.length, 1);
	assert.equal(spoofFeed.items[0].origin_device_id, null);
	const spoofSent: OrderPushMessage[] = [];
	await dispatchOrderNotifications(env, branch, {
		now,
		send: async (_subscription, message) => {
			spoofSent.push(message);
			return new Response(null, { status: 201 });
		}
	});
	assert.deepEqual(spoofSent.map((message) => message.device_id).sort(), [
		identity(1).device_id,
		identity(2).device_id
	]);
	// Event insertion shares the transaction: deliberately aborting it rolls the sale/header back too.
	await db
		.prepare(
			`CREATE TRIGGER notify_test_event_failure BEFORE INSERT ON antrean_notification_events WHEN NEW.idempotency_key='notify-rollback' BEGIN SELECT RAISE(ABORT,'injected notification event failure'); END`
		)
		.run();
	try {
		await assert.rejects(
			executeCheckout({
				db,
				branch,
				session: originSession,
				platform: { env: { ...env, VAPID_PRIVATE_KEY: undefined } },
				rawBody: { ...body, idempotency_key: 'notify-rollback' }
			})
		);
		assert.equal(
			await db
				.prepare(
					"SELECT COUNT(*) AS n FROM buku_kas WHERE cabang_id='samarinda' AND idempotency_key='notify-rollback'"
				)
				.first('n'),
			0
		);
	} finally {
		await db.prepare('DROP TRIGGER notify_test_event_failure').run();
	}

	// Recipients are branch/current-session scoped; origin, delivered, seen and expired recipients do not send.
	await reset();
	const origin = await register(1, { push: true });
	const audible = await register(2, { push: true });
	await register(3, { push: true, sound: false });
	const acknowledged = await register(4, { push: true });
	const expired = await register(5, { push: true });
	await register(6, { push: true, session: session(6, 'balikpapan') });
	const sequence = await seedOrder('recipient-order', identity(1).device_id);
	await acknowledgeNotifications(env, branch, acknowledged, {
		...identity(4),
		cursor: sequence,
		kind: 'delivered'
	});
	await db
		.prepare('DELETE FROM auth_sessions WHERE cabang_id=? AND id=?')
		.bind(branch, expired.id)
		.run();
	const sent: OrderPushMessage[] = [];
	await dispatchOrderNotifications(env, branch, {
		now,
		send: async (_subscription, message) => {
			sent.push(message);
			return new Response(null, { status: 201 });
		}
	});
	assert.deepEqual(sent.map((message) => message.device_id).sort(), [
		identity(2).device_id,
		identity(3).device_id
	]);
	assert.equal(
		sent.find((message) => message.device_id === identity(3).device_id)!.sound_enabled,
		false
	);
	assert.equal(sent[0].origin_device_id, identity(1).device_id);
	assert.equal((await deviceById(env, identity(4).device_id))!.seen_cursor, 0);
	await dispatchOrderNotifications(env, branch, {
		now: now + 60000,
		send: async () => {
			throw new Error('duplicate sent delivery');
		}
	});
	assert.equal((await deliveries()).filter((row) => row.state === 'sent').length, 2);
	await acknowledgeNotifications(env, branch, audible, {
		...identity(2),
		cursor: sequence,
		kind: 'seen'
	});
	assert.equal((await deviceById(env, identity(3).device_id))!.seen_cursor, 0);
	assert.equal(
		(
			await resolveCheckoutNotificationOrigin(
				env,
				branch,
				origin,
				identity(1).device_id,
				identity(1).device_token
			)
		).originDeviceId,
		identity(1).device_id
	);
	await revokeNotificationSession({ env }, branch, origin.id);
	assert.equal((await deviceById(env, identity(1).device_id))!.active, 0);
	assert.equal(
		(
			await resolveCheckoutNotificationOrigin(
				env,
				branch,
				origin,
				identity(1).device_id,
				identity(1).device_token
			)
		).originDeviceId,
		null
	);
}
