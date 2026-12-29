import assert from 'node:assert/strict';
import { branchContext } from '../../lib/server/branchResolver';
import {
	countPendingOrdersBefore,
	listOrderQueue,
	transitionOrderPreparation
} from '../../lib/server/orderQueue/useCase';
import { GET as AntreanGet } from '../../routes/api/antrean/+server';
import { POST as AntreanStatusPost } from '../../routes/api/antrean/status/+server';
import { voidTransaksiKasir } from '../../lib/server/services/transaksiKasirService';
import { previewArchive, runArchive } from '../../lib/server/archive/archiveUseCase';
import { assertCoordinatedBadge, expectStatus, seedQueueRow } from './queueFixture';
import { db, samarinda, ownerSession, apiEvent } from './antreanFixture';

export async function checkQueueRoutes() {
	// Route auth/role/cabang/body.
	for (const role of ['tamu']) {
		for (const requestedBranch of ['samarinda', 'balikpapan']) {
			const denied = apiEvent(
				'GET',
				`https://test.invalid/api/antrean?branch=${requestedBranch}`,
				role,
				'samarinda'
			);
			await expectStatus(() => AntreanGet({ ...denied, platform: undefined } as never), 403);
		}
		const deniedPost = apiEvent(
			'POST',
			'https://test.invalid/api/antrean/status',
			role,
			'samarinda'
		);
		await expectStatus(
			() => AntreanStatusPost({ ...deniedPost, platform: undefined } as never),
			403
		);
	}
	for (const role of ['tamu']) {
		let bodyRead = false;
		const deniedBody = apiEvent(
			'POST',
			'https://test.invalid/api/antrean/status',
			role,
			'samarinda'
		);
		await expectStatus(
			() =>
				AntreanStatusPost({
					...deniedBody,
					request: {
						json: async () => {
							bodyRead = true;
							throw new Error('denied role must not read request body');
						}
					},
					platform: undefined
				} as never),
			403
		);
		assert.equal(bodyRead, false, `${role} denial must precede JSON body parsing`);
	}
	const anonymous = apiEvent('GET', 'https://test.invalid/api/antrean', 'kasir', 'samarinda');
	await expectStatus(
		() => AntreanGet({ ...anonymous, locals: {}, platform: undefined } as never),
		401
	);
	await expectStatus(
		() => AntreanStatusPost({ ...anonymous, locals: {}, platform: undefined } as never),
		401
	);
	await expectStatus(
		() =>
			AntreanGet(
				apiEvent(
					'GET',
					'https://test.invalid/api/antrean?branch=balikpapan&state=pending',
					'kasir',
					'samarinda'
				) as never
			),
		403
	);
	await expectStatus(
		() =>
			AntreanStatusPost(
				apiEvent('POST', 'https://test.invalid/api/antrean/status', 'tamu', 'samarinda', {
					idempotency_key: 'antrean-new-0002',
					target: 'done',
					expected_revision: 0
				}) as never
			),
		403
	);
	await expectStatus(
		() =>
			AntreanStatusPost(
				apiEvent('POST', 'https://test.invalid/api/antrean/status', 'kasir', 'samarinda', {
					idempotency_key: 'pendek',
					target: 'done',
					expected_revision: 0
				}) as never
			),
		400
	);
	const productionUrl = 'https://test.invalid/api/antrean?production=only';
	for (const [role, suffix] of [
		['tamu', ''],
		['kasir', '&branch=balikpapan']
	]) {
		await expectStatus(
			() => AntreanGet(apiEvent('GET', productionUrl + suffix, role, 'samarinda') as never),
			403
		);
	}
	const productionBody = {
		production: true,
		expectedBranch: 'samarinda',
		expectedUserId: 'kasir-1',
		idempotency_key: 'kiosk:local-test',
		expected_revision: 0,
		target: 'done'
	};
	for (const [override, status] of [
		[{ expectedUserId: 'another' }, 403],
		[{ expectedBranch: 'balikpapan' }, 403],
		[{ idempotency_key: 'kiosk:web:ZT-ABC234' }, 400],
		[{ target: 'pending' }, 400],
		[{ expected_revision: 1 }, 400],
		[{}, 503]
	] as const) {
		await expectStatus(
			() =>
				AntreanStatusPost(
					apiEvent('POST', 'https://test.invalid/api/antrean/status', 'kasir', 'samarinda', {
						...productionBody,
						...override
					}) as never
				),
			status
		);
	}
	let calls = 0;
	const pilot = {
		env: {
			REALTIME_HUB: {
				idFromName(name: string) {
					assert.equal(name, 'cashier:samarinda');
					return name;
				},
				get: () => ({
					fetch: async (request: Request) => {
						calls++;
						const input = (await request.json()) as Record<string, unknown>;
						assert.equal(input.branch, 'samarinda');
						if (input.action === 'list') return Response.json({ orders: [], before: null });
						assert.equal(input.actor, 'kasir-1');
						return Response.json({
							state: 'prepared',
							prepared: { by: input.actor, at: new Date().toISOString() },
							replay: false
						});
					}
				})
			}
		}
	};
	const productionRead = await AntreanGet({
		...apiEvent('GET', productionUrl, 'kasir', 'samarinda'),
		platform: pilot
	} as never);
	assert.deepEqual(await productionRead.json(), { ok: true, data: { orders: [], before: null } });
	const productionFinish = await AntreanStatusPost({
		...apiEvent('POST', 'https://test.invalid/api/antrean/status', 'kasir', 'samarinda', {
			...productionBody,
			actor: 'other'
		}),
		platform: pilot
	} as never);
	assert.equal((await productionFinish.json()).data.preparation_completed_by, 'kasir-1');
	assert.equal(calls, 2);
	await assertCoordinatedBadge(db);
	const getOk = (await AntreanGet(
		apiEvent('GET', 'https://test.invalid/api/antrean?state=pending', 'kasir', 'samarinda') as never
	)) as Response;
	assert.equal(getOk.status, 200);
	const getJson = (await getOk.json()) as {
		ok: boolean;
		data: { items: Array<{ idempotency_key: string }>; pending_count: number };
	};
	assert.equal(getJson.ok, true);
	assert.ok(Array.isArray(getJson.data.items));
	const badgeUrl = 'https://test.invalid/api/antrean?state=pending&limit=1&count_only=1';
	for (const role of ['kasir', 'pemilik'] as const) {
		const badge = (await AntreanGet(
			apiEvent('GET', badgeUrl, role, 'samarinda') as never
		)) as Response;
		assert.equal(badge.status, 200);
		assert.deepEqual(await badge.json(), {
			ok: true,
			data: { pending_count: getJson.data.pending_count }
		});
		assert.match(badge.headers.get('cache-control') ?? '', /no-store/);
	}
	await expectStatus(
		() => AntreanGet(apiEvent('GET', badgeUrl, 'tamu', 'samarinda') as never),
		403
	);
	await expectStatus(
		() =>
			AntreanGet(apiEvent('GET', badgeUrl + '&branch=balikpapan', 'kasir', 'samarinda') as never),
		403
	);
	const statusOk = (await AntreanStatusPost(
		apiEvent('POST', 'https://test.invalid/api/antrean/status', 'kasir', 'samarinda', {
			idempotency_key: 'antrean-new-0002',
			target: 'done',
			expected_revision: 0
		}) as never
	)) as Response;
	assert.equal(statusOk.status, 200);
	const ownerGet = await AntreanGet(
		apiEvent('GET', 'https://test.invalid/api/antrean', 'pemilik', 'samarinda') as never
	);
	assert.equal(ownerGet.status, 200);
	await seedQueueRow(db, {
		bukuKasId: 'bk-antrean-cross-route',
		transactionId: 'trx-antrean-cross-route',
		idempotencyKey: 'antrean-new-0002',
		branch: 'balikpapan',
		waktu: '2026-09-28T04:00:00.000Z'
	});
	const ownerPost = await AntreanStatusPost(
		apiEvent(
			'POST',
			'https://test.invalid/api/antrean/status?branch=balikpapan',
			'pemilik',
			'samarinda',
			{
				branch: 'balikpapan',
				idempotency_key: 'antrean-new-0002',
				target: 'done',
				expected_revision: 1
			}
		) as never
	);
	assert.equal(ownerPost.status, 200);
	const crossBranch = await listOrderQueue(db, branchContext('balikpapan'), { state: 'pending' });
	const unmodifiedCrossTenant = crossBranch.items.find(
		(item) => item.idempotency_key === 'antrean-new-0002'
	);
	assert.equal(unmodifiedCrossTenant?.preparation_state, 'pending');
	assert.equal(unmodifiedCrossTenant?.preparation_revision, 0);

	// Void menghapus kartu pending/done.
	await seedQueueRow(db, {
		bukuKasId: 'bk-void',
		transactionId: 'trx-void-1',
		idempotencyKey: 'antrean-void-0006',
		waktu: '2026-09-28T05:00:00.000Z'
	});
	const voidResult = await voidTransaksiKasir(
		db,
		'samarinda',
		ownerSession,
		undefined,
		'trx-void-1'
	);
	assert.equal(voidResult.ok, true);
	const afterVoid = await listOrderQueue(db, samarinda, { state: 'pending', limit: 100 });
	assert.ok(!afterVoid.items.some((i) => i.idempotency_key === 'antrean-void-0006'));
	await expectStatus(
		() =>
			transitionOrderPreparation(
				db,
				samarinda,
				{ userId: 'owner-antrean', role: 'pemilik' },
				{ idempotency_key: 'antrean-void-0006', target: 'done', expected_revision: 0 }
			),
		404
	);

	// Arsip menolak pending dalam cutoff dan preview menandai blocker.
	await seedQueueRow(db, {
		bukuKasId: 'bk-arsip-pending',
		transactionId: 'trx-arsip-pending',
		idempotencyKey: 'antrean-arsip-0007',
		waktu: '2025-12-01T01:00:00.000Z'
	});
	assert.equal(await countPendingOrdersBefore(db, samarinda, '2026-01-01T00:00:00.000Z'), 1);
	const preview = await previewArchive(db, samarinda, 2026);
	assert.equal(preview.pending_orders, 1);
	const mockBucket = {
		async put() {},
		async get() {
			return null;
		}
	};
	let archiveStatus = 0;
	try {
		await runArchive(db, mockBucket, samarinda, 2026);
	} catch (error) {
		archiveStatus = Number((error as { status?: number }).status ?? 0);
	}
	assert.equal(archiveStatus, 409);
}
