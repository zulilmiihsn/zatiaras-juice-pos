import assert from 'node:assert/strict';
import { fakeCapsDb } from './fakeCapsDb';
import { getD1Database } from '../../lib/server/branchResolver';
import { listOrderQueue } from '../../lib/server/orderQueue/useCase';
import { executeCheckout, CheckoutUseCaseError } from '../../lib/server/checkout/checkoutUseCase';
import { getCheckoutCapabilities } from '../../lib/server/checkout/dataLoader';
import { filterQueueOrders } from '../../lib/utils/orderQueueCards';
import { seedQueueRow } from './queueFixture';
import type { checkQueueCheckout } from './antreanCheckoutChecks';
import { db, samarinda } from './antreanFixture';

export async function checkQueueArchiveAndSchema({
	checkoutEnv,
	checkoutSource,
	checkoutQuote
}: Awaited<ReturnType<typeof checkQueueCheckout>>) {
	assert.equal(
		await db
			.prepare('SELECT COUNT(*) AS n FROM buku_kas WHERE id = ? AND cabang_id = ?')
			.bind('bk-arsip-pending', 'samarinda')
			.first<number>('n'),
		1
	);

	// Saring antrean berdasarkan nama atau nomor (murni, tanpa IO).
	const sampleCards = [
		{
			idempotency_key: 'k-1',
			transaction_id: 't-1',
			buku_kas_id: 'bk-1',
			preparation_completed_at: null,
			nominal: 10000,
			nomor_harian: 7,
			nama_pelanggan: 'Ilham',
			waktu: '2026-09-29T04:00:00.000Z',
			preparation_state: 'pending' as const,
			preparation_revision: 0,
			items: [],
			unsynced: false
		},
		{
			idempotency_key: 'k-2',
			transaction_id: 't-2',
			buku_kas_id: 'bk-2',
			preparation_completed_at: null,
			nominal: 20000,
			nomor_harian: 142,
			nama_pelanggan: 'Haura',
			waktu: '2026-09-29T05:00:00.000Z',
			preparation_state: 'pending' as const,
			preparation_revision: 0,
			items: [],
			unsynced: false
		},
		{
			idempotency_key: 'k-3',
			transaction_id: 'k-3',
			buku_kas_id: null,
			preparation_completed_at: null,
			nominal: null,
			nomor_harian: null,
			nama_pelanggan: 'Budi',
			waktu: '2026-09-29T06:00:00.000Z',
			preparation_state: 'pending' as const,
			preparation_revision: 0,
			items: [],
			unsynced: true
		}
	];
	assert.equal(filterQueueOrders(sampleCards, '').length, 3);
	assert.deepEqual(
		filterQueueOrders(sampleCards, 'ilha').map((c) => c.idempotency_key),
		['k-1']
	);
	assert.deepEqual(
		filterQueueOrders(sampleCards, 'HAU').map((c) => c.idempotency_key),
		['k-2']
	);
	assert.deepEqual(
		filterQueueOrders(sampleCards, '42').map((c) => c.idempotency_key),
		['k-2']
	);
	assert.deepEqual(
		filterQueueOrders(sampleCards, '007').map((c) => c.idempotency_key),
		['k-1']
	);
	assert.deepEqual(
		filterQueueOrders(sampleCards, 'budi').map((c) => c.idempotency_key),
		['k-3']
	);
	assert.deepEqual(filterQueueOrders(sampleCards, 'zzz-tidak-ada'), []);
	assert.deepEqual(
		filterQueueOrders(sampleCards, '142 haura').map((c) => c.idempotency_key),
		['k-2']
	);
	assert.deepEqual(
		filterQueueOrders(sampleCards, 'haura 142').map((c) => c.idempotency_key),
		['k-2']
	);
	assert.deepEqual(
		filterQueueOrders(sampleCards, '007 ilham').map((c) => c.idempotency_key),
		['k-1']
	);
	assert.deepEqual(filterQueueOrders(sampleCards, '142 ilham'), []);
	assert.deepEqual(filterQueueOrders(sampleCards, '007 budi'), []);

	// Selesai dibatasi 7 hari; Masuk/Diproses tanpa batas tanggal.
	const dayMs = 24 * 60 * 60 * 1000;
	await seedQueueRow(db, {
		bukuKasId: 'bk-done-sepekan',
		transactionId: 'trx-done-sepekan',
		idempotencyKey: 'antrean-done-sepekan',
		waktu: new Date(Date.now() - dayMs).toISOString(),
		state: 'done',
		completedAt: new Date(Date.now() - dayMs).toISOString(),
		withItems: false
	});
	await seedQueueRow(db, {
		bukuKasId: 'bk-done-lawas',
		transactionId: 'trx-done-lawas',
		idempotencyKey: 'antrean-done-lawas',
		waktu: new Date(Date.now() - 10 * dayMs).toISOString(),
		state: 'done',
		completedAt: new Date(Date.now() - 10 * dayMs).toISOString(),
		withItems: false
	});
	await seedQueueRow(db, {
		bukuKasId: 'bk-pending-lawas',
		transactionId: 'trx-pending-lawas',
		idempotencyKey: 'antrean-pending-lawas',
		waktu: new Date(Date.now() - 10 * dayMs).toISOString(),
		withItems: false
	});
	// Periksa SQL produksi agar hitungan tidak kembali membaca seluruh riwayat cabang.
	let countSql = '';
	const tracedDb = {
		prepare(sql: string) {
			if (/COUNT\(/i.test(sql)) countSql = sql;
			return db.prepare(sql);
		}
	} as typeof db;
	const donePage = await listOrderQueue(tracedDb, samarinda, { state: 'done', limit: 50 });
	const plan = await db
		.prepare(`EXPLAIN QUERY PLAN ${countSql}`)
		.bind(samarinda, '2026-01-01T16:00:00.000Z', samarinda)
		.all<{ detail: string }>();
	assert.ok(plan.results.some((row) => row.detail.includes('idx_buku_kas_branch_preparation')));
	assert.ok(plan.results.some((row) => row.detail.includes('idx_buku_kas_pos_done_recent')));
	assert.equal(
		donePage.counts?.done,
		donePage.items.length,
		'badge Selesai mengikuti batas 7 hari'
	);
	assert.ok(
		donePage.items.some((i) => i.idempotency_key === 'antrean-done-sepekan'),
		'selesai kemarin tetap tampil'
	);
	assert.ok(
		!donePage.items.some((i) => i.idempotency_key === 'antrean-done-lawas'),
		'selesai 10 hari lalu disembunyikan'
	);
	const pendingLawas = await listOrderQueue(db, samarinda, { state: 'pending', limit: 100 });
	assert.ok(
		pendingLawas.items.some((i) => i.idempotency_key === 'antrean-pending-lawas'),
		'pending lawas wajib tetap tampil'
	);

	// Deteksi capability jujur — semua true di skema penuh, false per artefak hilang.
	const capsPenuh = await getCheckoutCapabilities(db, samarinda);
	assert.deepEqual(capsPenuh, {
		stockTrackingAvailable: true,
		ingredientTrackingAvailable: true,
		idempotencyAvailable: true,
		salesSummaryAvailable: true,
		transactionSnapshotAvailable: true,
		nomorHarianAvailable: true
	});
	const skemaPenuh = {
		tables: [
			'pos_nomor_harian',
			'resep_produk',
			'ringkasan_penjualan_harian',
			'penjualan_produk_harian'
		],
		bukuKas: ['idempotency_key', 'nomor_harian', 'tanggal_nomor'],
		produk: ['lacak_stok', 'lacak_bahan'],
		transaksiKasir: ['nama_produk']
	};
	assert.deepEqual(await getCheckoutCapabilities(fakeCapsDb(skemaPenuh), samarinda), {
		stockTrackingAvailable: true,
		ingredientTrackingAvailable: true,
		idempotencyAvailable: true,
		salesSummaryAvailable: true,
		transactionSnapshotAvailable: true,
		nomorHarianAvailable: true
	});
	const tanpaSatu: Array<{ nama: string; ubah: () => typeof skemaPenuh; mati: string }> = [
		{
			nama: 'tanpa lacak_stok',
			ubah: () => ({ ...skemaPenuh, produk: ['lacak_bahan'] }),
			mati: 'stockTrackingAvailable'
		},
		{
			nama: 'tanpa lacak_bahan',
			ubah: () => ({ ...skemaPenuh, produk: ['lacak_stok'] }),
			mati: 'ingredientTrackingAvailable'
		},
		{
			nama: 'tanpa tabel resep',
			ubah: () => ({
				...skemaPenuh,
				tables: skemaPenuh.tables.filter((t) => t !== 'resep_produk')
			}),
			mati: 'ingredientTrackingAvailable'
		},
		{
			nama: 'tanpa idempotency_key',
			ubah: () => ({ ...skemaPenuh, bukuKas: ['nomor_harian', 'tanggal_nomor'] }),
			mati: 'idempotencyAvailable'
		},
		{
			nama: 'tanpa tabel ringkasan',
			ubah: () => ({
				...skemaPenuh,
				tables: skemaPenuh.tables.filter((t) => t !== 'ringkasan_penjualan_harian')
			}),
			mati: 'salesSummaryAvailable'
		},
		{
			nama: 'tanpa snapshot nama_produk',
			ubah: () => ({ ...skemaPenuh, transaksiKasir: [] }),
			mati: 'transactionSnapshotAvailable'
		},
		{
			nama: 'tanpa tabel nomor harian',
			ubah: () => ({
				...skemaPenuh,
				tables: skemaPenuh.tables.filter((t) => t !== 'pos_nomor_harian')
			}),
			mati: 'nomorHarianAvailable'
		}
	];
	for (const kasus of tanpaSatu) {
		const caps = await getCheckoutCapabilities(fakeCapsDb(kasus.ubah()), samarinda);
		assert.equal(
			(caps as unknown as Record<string, boolean>)[kasus.mati],
			false,
			`capability mati ${kasus.nama}`
		);
		const hidup = Object.entries(caps).filter(([k]) => k !== kasus.mati);
		assert.ok(
			hidup.every(([, v]) => v === true),
			`hanya satu capability mati ${kasus.nama}`
		);
	}

	assert.throws(() => getD1Database({ DB: db }, 'berau'), { status: 503 });
	assert.equal(getD1Database({ DB_BERAU_GROUP: db }, 'berau'), db);
	await assert.rejects(
		executeCheckout({
			db: fakeCapsDb({ ...skemaPenuh, bukuKas: ['nomor_harian', 'tanggal_nomor'] }),
			branch: samarinda,
			session: { userId: 'owner-antrean', role: 'pemilik' },
			platform: undefined,
			rawBody: null
		}),
		(error: unknown) =>
			error instanceof CheckoutUseCaseError &&
			error.status === 503 &&
			/idempotency/.test(error.message)
	);

	// Tanpa skema 0036, checkout gagal tertutup 503 dengan pesan jelas.
	assert.equal((await getCheckoutCapabilities(db, samarinda)).nomorHarianAvailable, true);
	await db.batch([
		db.prepare('DROP TRIGGER IF EXISTS trg_buku_kas_nomor_pair_guard'),
		db.prepare('DROP TRIGGER IF EXISTS trg_buku_kas_nomor_pair_update_guard'),
		db.prepare('DROP TABLE pos_nomor_harian')
	]);
	assert.equal((await getCheckoutCapabilities(db, samarinda)).nomorHarianAvailable, false);
	await assert.rejects(
		executeCheckout({
			db,
			branch: samarinda,
			session: { userId: 'owner-antrean', username: 'owner', role: 'pemilik' },
			platform: { env: checkoutEnv } as App.Platform,
			rawBody: {
				idempotency_key: 'antrean-tanpa-skema-0001',
				metode_bayar: 'tunai',
				cash_received: 15000,
				items: [checkoutSource],
				quote_token: checkoutQuote
			}
		}),
		(error: unknown) => error instanceof CheckoutUseCaseError && error.status === 503
	);
}
