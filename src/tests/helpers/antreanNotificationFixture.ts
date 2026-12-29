import assert from 'node:assert/strict';
import type { D1Database } from '@cloudflare/workers-types';
import { branchContext } from '../../lib/server/branchResolver';
import {
	buildOrderCreatedStatement,
	eventHead
} from '../../lib/server/orderNotifications/repository';
import { registerNotificationDevice } from '../../lib/server/orderNotifications/useCase';
import type { AuthSession } from '../../lib/server/sessionStore';
import type { OrderPushSubscription } from '../../lib/types/orderNotifications';
import { createTestD1 } from './testD1';

export const first = await createTestD1();
export const second = await createTestD1();
export const db = first.db,
	remote = second.db;
export const branch = branchContext('samarinda'),
	other = branchContext('balikpapan');
export const now = Date.parse('2026-10-04T01:00:00.000Z');
export const realNow = Date.now;
export const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
	'sign',
	'verify'
]);
const privateJwk = await crypto.subtle.exportKey('jwk', keys.privateKey);
const publicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
export const env = {
	DB_SAMARINDA_GROUP: db,
	DB_BALIKPAPAN_GROUP: remote,
	VAPID_PUBLIC_KEY: encode(publicRaw),
	VAPID_PRIVATE_KEY: privateJwk.d!,
	VAPID_SUBJECT: 'mailto:notification-test@example.invalid',
	POS_PRICE_SIGNING_KEY: encode(crypto.getRandomValues(new Uint8Array(32))),
	POS_PRICE_SIGNING_KEY_ID: 'test'
};
export const subscription: OrderPushSubscription = {
	endpoint: 'https://fcm.googleapis.com/fcm/send/notification-test',
	keys: { p256dh: encode(publicRaw), auth: encode(crypto.getRandomValues(new Uint8Array(16))) }
};
const deviceTokens = new Map<number, string>();
export function identity(index: number) {
	let token = deviceTokens.get(index);
	if (!token) {
		token = crypto.randomUUID();
		deviceTokens.set(index, token);
	}
	return {
		device_id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
		device_token: token
	};
}
export function session(index: number, branchId = 'samarinda'): AuthSession {
	return {
		id: `${branchId}.notify-session-${index}`,
		userId: `notify-user-${branchId}-${index}`,
		username: `notify-${index}`,
		role: 'pemilik',
		branch: branchId,
		createdAt: now,
		expiresAt: now + 86400000,
		unlockedPages: [],
		unlockExpiresAt: 0
	};
}
export async function seedSession(value: AuthSession, database = db): Promise<void> {
	await database.batch([
		database
			.prepare(
				'INSERT OR IGNORE INTO profil(id,cabang_id,role,username,password) VALUES (?,?,?,?,?)'
			)
			.bind(value.userId, value.branch!, value.role, value.username, 'fixture-no-login'),
		database
			.prepare(
				`INSERT OR REPLACE INTO auth_sessions(id,cabang_id,user_id,username,role,created_at,expires_at,unlocked_pages,unlock_expires_at)
   VALUES (?,?,?,?,?,?,?,'[]',0)`
			)
			.bind(
				value.id,
				value.branch!,
				value.userId,
				value.username,
				value.role,
				value.createdAt,
				value.expiresAt
			)
	]);
}
export async function reset(): Promise<void> {
	for (const database of [db, remote])
		await database.batch(
			[
				'antrean_notification_deliveries',
				'antrean_notification_events',
				'antrean_notification_devices',
				'auth_sessions',
				'profil',
				'transaksi_kasir',
				'buku_kas',
				'produk'
			].map((table) => database.prepare(`DELETE FROM ${table}`))
		);
}
export async function seedOrder(
	key: string,
	origin: string | null = null,
	database = db,
	branchId = branch
): Promise<number> {
	const created = '2026-10-04T01:00:00.000Z';
	await database.batch([
		database
			.prepare(
				`INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal,jumlah,deskripsi,
   transaction_id,idempotency_key,stock_policy_mode,stock_policy_revision,stock_replay_disposition,
   preparation_state,preparation_revision,restored_from_archive,created_at,updated_at)
   VALUES (?,? ,?,'pos','in','pendapatan_usaha',15000,1,'Notifikasi',?,?,'tracked',0,'normal','pending',0,0,?,?)`
			)
			.bind(`bk-${key}`, branchId, created, `transaction-${key}`, key, created, created),
		buildOrderCreatedStatement(database, branchId, {
			bukuKasId: `bk-${key}`,
			idempotencyKey: key,
			originDeviceId: origin,
			createdAt: created
		})
	]);
	return eventHead(database, branchId);
}
export async function register(
	index: number,
	options: { push?: boolean; sound?: boolean; session?: AuthSession } = {}
): Promise<AuthSession> {
	const current = options.session ?? session(index);
	await seedSession(current, current.branch === 'balikpapan' ? remote : db);
	await registerNotificationDevice(env, current.branch === 'balikpapan' ? other : branch, current, {
		...identity(index),
		sound_enabled: options.sound ?? true,
		...(options.push
			? {
					subscription: { ...subscription, endpoint: `${subscription.endpoint}/${index}` }
				}
			: {})
	});
	return current;
}
export async function status(run: () => unknown, expected: number): Promise<void> {
	await assert.rejects(
		async () => run(),
		(error: { status?: number }) => error.status === expected
	);
}
export function event(
	method: string,
	path: string,
	current: AuthSession | null,
	body?: unknown,
	headers: Record<string, string> = {}
) {
	const url = new URL(`http://localhost${path}`);
	return {
		url,
		locals: { authSession: current },
		platform: { env },
		request: new Request(url, {
			method,
			headers: { ...headers, 'Content-Type': 'application/json' },
			...(body === undefined ? {} : { body: JSON.stringify(body) })
		})
	};
}
export async function deliveries(database: D1Database = db) {
	return (
		await database
			.prepare(
				'SELECT event_id,device_id,context_id,state,attempts,next_attempt_at,lease_until FROM antrean_notification_deliveries ORDER BY device_id,event_id'
			)
			.all<{
				event_id: string;
				device_id: string;
				context_id: string;
				state: string;
				attempts: number;
				next_attempt_at: number;
				lease_until: number;
			}>()
	).results;
}
