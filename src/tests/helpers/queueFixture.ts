import assert from 'node:assert/strict';
import { GET as AntreanGet } from '../../routes/api/antrean/+server';
import type { D1Database } from '@cloudflare/workers-types';

interface QueueRowSeed {
	bukuKasId: string;
	transactionId: string;
	idempotencyKey: string;
	branch?: string;
	waktu: string;
	nama?: string | null;
	state?: 'pending' | 'done' | null;
	startedAt?: string;
	completedAt?: string;
	revision?: number;
	sumber?: string;
	withItems?: boolean;
}

export async function seedQueueRow(db: D1Database, input: QueueRowSeed) {
	const branch = input.branch ?? 'samarinda';
	const state = input.state === undefined ? 'pending' : input.state;
	await db
		.prepare(
			`INSERT INTO buku_kas (
				id, cabang_id, waktu, sumber, tipe, jenis, nominal, jumlah, deskripsi,
				nama_pelanggan, metode_bayar, transaction_id, idempotency_key,
				stock_policy_mode, stock_policy_revision, stock_replay_disposition,
				preparation_state, preparation_started_at, preparation_revision,
				preparation_completed_at, preparation_completed_by,
				restored_from_archive, created_at, updated_at
			) VALUES (?, ?, ?, ?, 'in', 'pendapatan_usaha', 15000, 1, 'Penjualan Antrean',
				?, 'tunai', ?, ?,
				'tracked', 0, 'normal',
				?, ?, ?,
				?, ?,
				0, ?, ?)`
		)
		.bind(
			input.bukuKasId,
			branch,
			input.waktu,
			input.sumber ?? 'pos',
			input.nama ?? 'Pelanggan Antrean',
			input.transactionId,
			input.idempotencyKey,
			state,
			input.startedAt ?? null,
			input.revision ?? 0,
			state === 'done' ? (input.completedAt ?? '2026-09-28T02:00:00.000Z') : null,
			state === 'done' ? 'owner-antrean' : null,
			input.waktu,
			input.waktu
		)
		.run();
	if (input.withItems !== false && (input.sumber ?? 'pos') === 'pos') {
		await db
			.prepare(
				`INSERT INTO transaksi_kasir (
					id, cabang_id, buku_kas_id, produk_id, nama_kustom, jumlah, nominal, harga,
					nama_produk, harga_dasar, total_tambahan, gula, es, catatan,
					transaction_id, created_at, updated_at
				) VALUES (?, ?, ?, 'produk-jus', NULL, 1, 15000, 15000,
					'Jus Mangga (Jumbo)', 15000, 0, 'kurang', 'tanpa', 'tanpa es batu',
					?, ?, ?)`
			)
			.bind(
				`detail-${input.bukuKasId}`,
				branch,
				input.bukuKasId,
				input.transactionId,
				input.waktu,
				input.waktu
			)
			.run();
	}
}

export function queueApiEvent(
	db: D1Database,
	method: 'GET' | 'POST',
	url: string,
	role: string,
	branch: string,
	body?: unknown
) {
	return {
		request: new Request(url, {
			method,
			headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body)
		}),
		url: new URL(url),
		locals: {
			authSession: {
				id: `session-${role}`,
				userId: `${role}-1`,
				username: role,
				role,
				branch,
				createdAt: 0,
				expiresAt: Date.now() + 60_000,
				unlockedPages: [],
				unlockExpiresAt: 0
			}
		},
		platform: { env: { DB_SAMARINDA_GROUP: db } }
	};
}

export async function expectStatus(run: () => unknown, status: number): Promise<void> {
	await assert.rejects(
		async () => run(),
		(error: { status?: number }) => error.status === status
	);
}

export async function assertCoordinatedBadge(db: D1Database) {
	const time = '2026-09-28T05:00:00.000Z';
	const url =
		'https://test.invalid/api/antrean?count_only=1&production=1&branch=berau&user=kasir-1';
	let before: number | null = null;
	let reads = 0;
	const orders: Array<{ key: string; completed: string | null }> = [];
	const get = (target = url) =>
		AntreanGet({
			...queueApiEvent(db, 'GET', target, 'kasir', 'berau'),
			platform: {
				env: {
					DB_BERAU_GROUP: db,
					KIOSK_PRODUCTION_PILOT: 'berau',
					REALTIME_HUB: {
						idFromName: (name: string) => name,
						get: (name: string) => ({
							fetch: async () => {
								assert.equal(name, 'cashier:berau');
								reads++;
								return Response.json({ orders, before });
							}
						})
					}
				}
			}
		} as never);
	await expectStatus(() => get(url.replace('kasir-1', 'other')), 403);
	await expectStatus(() => get(url.replace('&branch=berau', '')), 403);
	await expectStatus(() => get(url.replace('berau', 'balikpapan')), 403);
	assert.equal(reads, 0);
	const count = async () => {
		const response = await get();
		assert.match(response.headers.get('cache-control') ?? '', /no-store/);
		const result = await response.json();
		assert.deepEqual(Object.keys(result.data).sort(), ['pending_count', 'production_pending']);
		assert.equal(result.data.production_pending, orders.length > 0);
		return result.data.pending_count;
	};
	const base = await count();
	const seed = (branch: string) =>
		seedQueueRow(db, {
			branch,
			bukuKasId: 'badge-' + branch,
			transactionId: 'badge-trx-' + branch,
			idempotencyKey: 'kiosk:badge-test',
			waktu: time,
			startedAt: time,
			withItems: false
		});
	await seed('balikpapan');
	orders.push({ key: 'kiosk:badge-test', completed: null });
	assert.equal(await count(), base + 1, 'only the coordinator has the order in this branch');
	await seed('berau');
	assert.equal(await count(), base + 1, 'D1 and coordinator overlap counts once');
	orders[0].completed = time;
	assert.equal(await count(), base, 'prepared while projection is pending');
	await db
		.prepare('UPDATE buku_kas SET preparation_revision = 2 WHERE cabang_id = ? AND id = ?')
		.bind('berau', 'badge-berau')
		.run();
	assert.equal(await count(), base + 1, 'an explicit reopen takes precedence');
	before = 100;
	await expectStatus(() => get(), 503);
	before = null;
	orders.push(orders[0]);
	await expectStatus(() => get(), 503);
}
