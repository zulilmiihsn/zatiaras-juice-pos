import assert from 'node:assert/strict';
import { branchContext } from '../../lib/server/branchResolver';
import {
	countPendingOrders,
	listOrderQueue,
	transitionOrderPreparation
} from '../../lib/server/orderQueue/useCase';
import { expectStatus, seedQueueRow } from './queueFixture';
import { db, samarinda } from './antreanFixture';

export async function checkQueueTransitions() {
	// Daftar, urutan, snapshot, pagination, dan isolasi cabang.
	await seedQueueRow(db, {
		bukuKasId: 'bk-old',
		transactionId: 'trx-old',
		idempotencyKey: 'antrean-old-0001',
		waktu: '2026-09-27T01:00:00.000Z',
		nama: 'Rina'
	});
	await seedQueueRow(db, {
		bukuKasId: 'bk-new',
		transactionId: 'trx-new',
		idempotencyKey: 'antrean-new-0002',
		waktu: '2026-09-28T01:00:00.000Z',
		nama: 'Budi'
	});
	await seedQueueRow(db, {
		bukuKasId: 'bk-manual',
		transactionId: 'trx-manual',
		idempotencyKey: 'antrean-manual-0003',
		waktu: '2026-09-28T02:00:00.000Z',
		sumber: 'catat',
		withItems: false
	});
	await seedQueueRow(db, {
		bukuKasId: 'bk-legacy',
		transactionId: 'trx-legacy',
		idempotencyKey: 'antrean-legacy-0004',
		waktu: '2026-09-28T03:00:00.000Z',
		state: null,
		withItems: false
	});
	await seedQueueRow(db, {
		bukuKasId: 'bk-other-branch',
		transactionId: 'trx-other',
		idempotencyKey: 'antrean-other-0005',
		branch: 'balikpapan',
		waktu: '2026-09-28T04:00:00.000Z'
	});
	const pendingPage = await listOrderQueue(db, samarinda, { state: 'pending', limit: 50 });
	assert.ok(
		pendingPage.items.some((i) => i.idempotency_key === 'antrean-old-0001'),
		'pending harus memuat pesanan lama'
	);
	assert.ok(
		!pendingPage.items.some((i) => i.idempotency_key === 'antrean-checkout-e2e-0001'),
		'checkout baru langsung Diproses, bukan Masuk'
	);
	assert.ok(
		!pendingPage.items.some((i) => i.idempotency_key === 'antrean-manual-0003'),
		'transaksi manual bukan pesanan'
	);
	assert.ok(
		!pendingPage.items.some((i) => i.idempotency_key === 'antrean-legacy-0004'),
		'legacy NULL bukan pesanan'
	);
	assert.ok(
		!pendingPage.items.some((i) => i.idempotency_key === 'antrean-other-0005'),
		'cabang lain terisolasi'
	);
	const orderedKeys = pendingPage.items.map((i) => i.idempotency_key);
	assert.ok(
		orderedKeys.indexOf('antrean-old-0001') < orderedKeys.indexOf('antrean-new-0002'),
		'pending tertua dulu'
	);
	const oldCard = pendingPage.items.find((i) => i.idempotency_key === 'antrean-old-0001');
	assert.equal(oldCard?.nama_pelanggan, 'Rina');
	assert.equal(oldCard?.items.length, 1);
	assert.equal(oldCard?.items[0]?.nama, 'Jus Mangga (Jumbo)');
	assert.equal(oldCard?.items[0]?.gula, 'kurang');
	assert.equal(oldCard?.items[0]?.catatan, 'tanpa es batu');
	// Nomor resmi terbawa ke daftar; baris seed lama (NULL) tetap tampil tanpa nomor.
	const checkoutProcessingPage = await listOrderQueue(db, samarinda, {
		state: 'processing',
		limit: 50
	});
	const checkoutCard = checkoutProcessingPage.items.find(
		(i) => i.idempotency_key === 'antrean-checkout-e2e-0001'
	);
	assert.equal(checkoutCard?.nomor_harian, 1);
	assert.equal(oldCard?.nomor_harian, null);
	await db
		.prepare(
			"UPDATE produk SET nama = 'Berubah' WHERE id = 'antrean-produk' AND cabang_id = 'samarinda'"
		)
		.run();
	const afterCatalogChange = await listOrderQueue(db, samarinda, { state: 'pending', limit: 50 });
	assert.equal(
		afterCatalogChange.items.find((i) => i.idempotency_key === 'antrean-old-0001')?.items[0]?.nama,
		'Jus Mangga (Jumbo)'
	);
	assert.equal(await countPendingOrders(db, samarinda), pendingPage.pending_count);
	const firstTwo = await listOrderQueue(db, samarinda, { state: 'pending', limit: 1 });
	assert.equal(firstTwo.counts?.pending, pendingPage.items.length, 'jumlah melampaui pagination');
	assert.equal(firstTwo.counts?.processing, checkoutProcessingPage.items.length);
	assert.equal(firstTwo.counts?.done, 0);
	assert.equal(firstTwo.items.length, 1);
	assert.equal(firstTwo.hasMore, true);
	assert.ok(firstTwo.nextCursor, 'cursor harus ada bila hasMore');
	const nextPage = await listOrderQueue(db, samarinda, {
		state: 'pending',
		limit: 50,
		cursor: firstTwo.nextCursor
	});
	assert.ok(
		!nextPage.items.some((i) => i.idempotency_key === firstTwo.items[0]?.idempotency_key),
		'pagination tidak boleh ganda'
	);

	// Selesai idempotent, Buka kembali ke Diproses, dan stale revision ditolak.
	const doneOnce = await transitionOrderPreparation(
		db,
		samarinda,
		{ userId: 'owner-antrean', role: 'pemilik' },
		{ idempotency_key: 'antrean-old-0001', target: 'done', expected_revision: 0 }
	);
	assert.equal(doneOnce.preparation_state, 'done');
	assert.equal(doneOnce.preparation_revision, 1);
	const doneAgain = await transitionOrderPreparation(
		db,
		samarinda,
		{ userId: 'owner-antrean', role: 'pemilik' },
		{ idempotency_key: 'antrean-old-0001', target: 'done', expected_revision: 1 }
	);
	assert.equal(doneAgain.idempotent, true);
	assert.equal(doneAgain.preparation_revision, 1);
	const reopened = await transitionOrderPreparation(
		db,
		samarinda,
		{ userId: 'kasir-1', role: 'kasir' },
		{ idempotency_key: 'antrean-old-0001', target: 'processing', expected_revision: 1 }
	);
	assert.equal(reopened.preparation_state, 'processing');
	assert.equal(reopened.preparation_revision, 2);

	// Diproses = `pending` + preparation_started_at, tanpa nilai state baru di DB.
	await seedQueueRow(db, {
		bukuKasId: 'bk-proses-0007',
		transactionId: 'trx-proses-0007',
		idempotencyKey: 'antrean-proses-0007',
		waktu: '2026-09-28T02:30:00.000Z',
		withItems: false
	});
	const started = await transitionOrderPreparation(
		db,
		samarinda,
		{ userId: 'kasir-1', role: 'kasir' },
		{ idempotency_key: 'antrean-proses-0007', target: 'processing', expected_revision: 0 }
	);
	assert.equal(started.preparation_state, 'processing');
	assert.equal(started.preparation_revision, 1);
	const startedAgain = await transitionOrderPreparation(
		db,
		samarinda,
		{ userId: 'kasir-1', role: 'kasir' },
		{ idempotency_key: 'antrean-proses-0007', target: 'processing', expected_revision: 1 }
	);
	assert.equal(startedAgain.idempotent, true);
	assert.equal(startedAgain.preparation_revision, 1);
	const pendingAfterStart = await listOrderQueue(db, samarinda, { state: 'pending', limit: 100 });
	assert.ok(
		!pendingAfterStart.items.some((i) => i.idempotency_key === 'antrean-proses-0007'),
		'pesanan diproses keluar dari tab Masuk'
	);
	const processingPage = await listOrderQueue(db, samarinda, {
		state: 'processing',
		limit: 100
	});
	assert.ok(
		processingPage.items.some((i) => i.idempotency_key === 'antrean-proses-0007'),
		'tab Diproses memuat pesanan yang sudah mulai'
	);
	assert.equal(
		processingPage.pending_count,
		pendingAfterStart.pending_count,
		'badge menghitung pesanan aktif termasuk Diproses'
	);
	const startedRow = (await db
		.prepare(
			'SELECT preparation_state, preparation_started_at FROM buku_kas WHERE cabang_id = ? AND id = ?'
		)
		.bind('samarinda', 'bk-proses-0007')
		.first()) as { preparation_state: string; preparation_started_at: string | null } | null;
	assert.equal(startedRow?.preparation_state, 'pending');
	assert.ok(startedRow?.preparation_started_at, 'mulai proses mengisi timestamp');
	const doneFromProcessing = await transitionOrderPreparation(
		db,
		samarinda,
		{ userId: 'kasir-1', role: 'kasir' },
		{ idempotency_key: 'antrean-proses-0007', target: 'done', expected_revision: 1 }
	);
	assert.equal(doneFromProcessing.preparation_state, 'done');
	assert.equal(doneFromProcessing.preparation_revision, 2);
	const reopenedFromProcessing = await transitionOrderPreparation(
		db,
		samarinda,
		{ userId: 'owner-antrean', role: 'pemilik' },
		{ idempotency_key: 'antrean-proses-0007', target: 'pending', expected_revision: 2 }
	);
	assert.equal(reopenedFromProcessing.preparation_state, 'pending');
	const clearedRow = (await db
		.prepare('SELECT preparation_started_at FROM buku_kas WHERE cabang_id = ? AND id = ?')
		.bind('samarinda', 'bk-proses-0007')
		.first()) as { preparation_started_at: string | null } | null;
	assert.equal(
		clearedRow?.preparation_started_at,
		null,
		'kembali ke Masuk mengosongkan timestamp proses'
	);
	await expectStatus(
		() =>
			transitionOrderPreparation(
				db,
				samarinda,
				{ userId: 'owner-antrean', role: 'pemilik' },
				{ idempotency_key: 'antrean-proses-0007', target: 'done', expected_revision: 0 }
			),
		409
	);
	await expectStatus(
		() =>
			transitionOrderPreparation(
				db,
				samarinda,
				{ userId: 'owner-antrean', role: 'pemilik' },
				{ idempotency_key: 'antrean-old-0001', target: 'done', expected_revision: 1 }
			),
		409
	);
	await expectStatus(
		() =>
			transitionOrderPreparation(
				db,
				samarinda,
				{ userId: 'owner-antrean', role: 'pemilik' },
				{ idempotency_key: 'antrean-legacy-0004', target: 'done', expected_revision: 0 }
			),
		409
	);
	await expectStatus(
		() =>
			transitionOrderPreparation(
				db,
				branchContext('balikpapan'),
				{ userId: 'owner-antrean', role: 'pemilik' },
				{ idempotency_key: 'antrean-new-0002', target: 'done', expected_revision: 0 }
			),
		404
	);
	await expectStatus(
		() =>
			transitionOrderPreparation(
				db,
				samarinda,
				{ userId: 'owner-antrean', role: 'pemilik' },
				{ idempotency_key: 'tidak-ada-0000', target: 'done', expected_revision: 0 }
			),
		404
	);

	// A void between the initial read and CAS must remain a not-found response.
	await seedQueueRow(db, {
		bukuKasId: 'bk-antrean-disappears',
		transactionId: 'trx-antrean-disappears',
		idempotencyKey: 'antrean-disappears-0001',
		waktu: '2026-09-28T03:00:00.000Z'
	});
	await db
		.prepare(
			`CREATE TRIGGER delete_queue_row_during_transition
			 BEFORE UPDATE OF preparation_state ON buku_kas
			 WHEN OLD.id = 'bk-antrean-disappears'
			 BEGIN
				DELETE FROM transaksi_kasir WHERE buku_kas_id = OLD.id AND cabang_id = OLD.cabang_id;
				DELETE FROM buku_kas WHERE id = OLD.id AND cabang_id = OLD.cabang_id;
				SELECT RAISE(IGNORE);
			 END`
		)
		.run();
	try {
		await expectStatus(
			() =>
				transitionOrderPreparation(
					db,
					samarinda,
					{ userId: 'owner-antrean', role: 'pemilik' },
					{
						idempotency_key: 'antrean-disappears-0001',
						target: 'done',
						expected_revision: 0
					}
				),
			404
		);
	} finally {
		await db.prepare('DROP TRIGGER IF EXISTS delete_queue_row_during_transition').run();
	}
}
