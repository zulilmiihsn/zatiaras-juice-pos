import assert from 'node:assert/strict';
import { branchContext } from '../../lib/server/branchResolver';
import { writeStockPolicy } from '../../lib/server/stock/stockPolicy';
import { CheckoutUseCaseError } from '../../lib/server/checkout/checkoutUseCase';
import { voidTransaksiKasir } from '../../lib/server/services/transaksiKasirService';
import type { D1Database } from '@cloudflare/workers-types';
import type { checkStockPolicyCheckout } from './stockPolicyCheckoutChecks';
import { actor } from './stockPolicyFixture';

export async function checkStockPolicyVoidAndRace(
	checkoutDb: D1Database,
	{
		checkoutPlatform,
		checkoutProduct,
		trackedSale,
		ignoredSale
	}: Awaited<ReturnType<typeof checkStockPolicyCheckout>>
) {
	const voidSession = {
		id: 'session-checkout',
		userId: 'owner-checkout',
		username: 'owner',
		role: 'pemilik',
		branch: 'samarinda',
		createdAt: 0,
		expiresAt: 1,
		unlockedPages: [],
		unlockExpiresAt: 0
	} as NonNullable<App.Locals['authSession']>;
	await voidTransaksiKasir(
		checkoutDb,
		'samarinda',
		voidSession,
		checkoutPlatform,
		trackedSale.data.transaction_id
	);
	assert.equal(
		await checkoutDb
			.prepare("SELECT stok FROM produk WHERE id = 'checkout-product'")
			.first<number>('stok'),
		2
	);
	assert.equal(
		await checkoutDb
			.prepare("SELECT COUNT(*) AS n FROM produk_mutasi WHERE referensi_id = ? AND sumber = 'void'")
			.bind(trackedSale.data.transaction_id)
			.first<number>('n'),
		1
	);
	const duplicateVoid = await voidTransaksiKasir(
		checkoutDb,
		'samarinda',
		voidSession,
		checkoutPlatform,
		trackedSale.data.transaction_id
	);
	assert.equal(duplicateVoid.duplicate, true);

	await voidTransaksiKasir(
		checkoutDb,
		'samarinda',
		voidSession,
		checkoutPlatform,
		ignoredSale.data.transaction_id
	);
	assert.equal(
		await checkoutDb
			.prepare("SELECT stok FROM produk WHERE id = 'ignored-product'")
			.first<number>('stok'),
		0,
		'ignored sale void must not increase product after policy re-enabled'
	);

	await checkoutDb.batch([
		checkoutDb.prepare(
			`INSERT INTO produk (id, cabang_id, nama, harga, stok, lacak_stok, is_active)
				 VALUES ('restored-product', 'samarinda', 'Produk Restore', 5000, 10, 1, 1)`
		),
		checkoutDb.prepare(
			`INSERT INTO produk_mutasi (
					id, cabang_id, produk_id, delta_jumlah, stok_setelah, sumber, referensi_id
				) VALUES ('restored-pos-ledger', 'samarinda', 'restored-product', -2, 8, 'pos', 'restored-tx')`
		),
		checkoutDb.prepare("UPDATE produk SET stok = 10 WHERE id = 'restored-product'"),
		checkoutDb.prepare(
			`INSERT INTO buku_kas (
					id, cabang_id, waktu, sumber, tipe, jenis, nominal, jumlah, transaction_id,
					restored_from_archive
				) VALUES ('restored-header', 'samarinda', '2026-09-24T00:00:00.000Z', 'pos',
					'in', 'pendapatan_usaha', 5000, 1, 'restored-tx', 1)`
		),
		checkoutDb.prepare(
			`INSERT INTO transaksi_kasir (
					id, cabang_id, buku_kas_id, produk_id, jumlah, nominal, harga, nama_produk,
					nominal_hpp, transaction_id, created_at
				) VALUES ('restored-item', 'samarinda', 'restored-header', 'restored-product', 1,
					5000, 5000, 'Produk Restore', 0, 'restored-tx', '2026-09-24T00:00:00.000Z')`
		),
		checkoutDb.prepare(
			`INSERT INTO bahan_mutasi (
					id, cabang_id, bahan_id, delta_jumlah, stok_setelah, sumber, referensi_id
				) VALUES ('restored-ingredient-ledger', 'samarinda', 'recipe-ingredient', -3, 97,
					'pos', 'restored-tx')`
		)
	]);
	// An import retains its origin even after its ledger rows are archived and restored.
	await checkoutDb.batch([
		checkoutDb.prepare(
			"INSERT INTO pos_impor_supabase (cabang_id,buku_kas_id,transaction_id) VALUES ('samarinda','import-header','import-tx')"
		),
		checkoutDb.prepare(
			"INSERT INTO buku_kas (id,cabang_id,waktu,sumber,tipe,jenis,nominal,transaction_id) VALUES ('import-header','samarinda','2026-11-14T00:00:00Z','pos','in','pendapatan_usaha',5000,'import-tx')"
		)
	]);
	await assert.rejects(
		voidTransaksiKasir(checkoutDb, 'samarinda', voidSession, checkoutPlatform, 'import-tx'),
		/impor.*tidak dapat dibatalkan/i
	);
	assert.equal(
		await checkoutDb
			.prepare("SELECT revision FROM buku_kas WHERE id='import-header'")
			.first('revision'),
		0
	);
	await assert.rejects(
		checkoutDb
			.prepare("UPDATE buku_kas SET mutation_token='racing-claim' WHERE id='import-header'")
			.run(),
		/LEGACY_IMPORT_VOID_BLOCKED/
	);
	await voidTransaksiKasir(checkoutDb, 'samarinda', voidSession, checkoutPlatform, 'restored-tx');
	assert.equal(
		await checkoutDb
			.prepare("SELECT stok FROM produk WHERE id = 'restored-product'")
			.first<number>('stok'),
		10
	);
	assert.equal(
		await checkoutDb
			.prepare("SELECT stok_saat_ini FROM bahan WHERE id = 'recipe-ingredient'")
			.first<number>('stok_saat_ini'),
		90,
		'restored void must not restore ingredient inventory'
	);

	const concurrent = await Promise.allSettled([
		checkoutProduct('last-product', 8_000, 'last-checkout-a'),
		checkoutProduct('last-product', 8_000, 'last-checkout-b')
	]);
	assert.equal(concurrent.filter((result) => result.status === 'fulfilled').length, 1);
	assert.equal(
		await checkoutDb
			.prepare("SELECT stok FROM produk WHERE id = 'last-product'")
			.first<number>('stok'),
		0
	);

	let racedBatch = false;
	const raceDb = {
		prepare: checkoutDb.prepare.bind(checkoutDb),
		async batch(statements: Parameters<D1Database['batch']>[0]) {
			if (!racedBatch) {
				racedBatch = true;
				await writeStockPolicy(checkoutDb, branchContext('samarinda'), {
					expectedRevision: 2,
					mode: 'ignored',
					actor,
					now: '2026-09-24T07:00:00.000Z'
				});
			}
			return checkoutDb.batch(statements);
		}
	} as D1Database;
	await assert.rejects(
		checkoutProduct('race-product', 9_000, 'policy-race-1', raceDb, checkoutPlatform),
		(error: unknown) => error instanceof CheckoutUseCaseError && error.status === 412
	);
	assert.equal(
		await checkoutDb
			.prepare("SELECT stok FROM produk WHERE id = 'race-product'")
			.first<number>('stok'),
		1
	);
	assert.equal(
		await checkoutDb
			.prepare("SELECT COUNT(*) AS n FROM buku_kas WHERE idempotency_key = 'policy-race-1'")
			.first<number>('n'),
		0
	);

	// Void kalah CAS harus 409 tanpa side effect, bukan raw constraint failure.
	// Produk_mutasi loser-safe via INSERT..SELECT..WHERE EXISTS, bukan VALUES ELSE 0.
	const aud012Sale = await checkoutProduct('checkout-product', 10_000, 'aud-012-loser-1');
	const aud012Tx = aud012Sale.data.transaction_id as string;
	const aud012StockBefore = await checkoutDb
		.prepare("SELECT stok FROM produk WHERE id = 'checkout-product'")
		.first<number>('stok');
	const aud012VoidCountBefore = await checkoutDb
		.prepare("SELECT COUNT(*) AS n FROM produk_mutasi WHERE referensi_id = ? AND sumber = 'void'")
		.bind(aud012Tx)
		.first<number>('n');
	assert.equal(aud012VoidCountBefore, 0);
	const aud012Session = {
		id: 'session-aud012',
		userId: 'owner-checkout',
		username: 'owner',
		role: 'pemilik',
		branch: 'samarinda',
		createdAt: 0,
		expiresAt: 1,
		unlockedPages: [],
		unlockExpiresAt: 0
	} as NonNullable<App.Locals['authSession']>;
	let aud012WinnerInjected = false;
	const aud012OrigBatch = checkoutDb.batch.bind(checkoutDb);
	// Bungkus db tanpa mutasi objek asli (proxy workerd beku, patch langsung gagal diam).
	const aud012RaceDb = {
		prepare: checkoutDb.prepare.bind(checkoutDb),
		async batch(statements: Parameters<D1Database['batch']>[0]) {
			if (!aud012WinnerInjected) {
				aud012WinnerInjected = true;
				// Pemenang gaya edit metode bayar: bump revision + token setelah void baca header.
				await aud012OrigBatch([
					checkoutDb
						.prepare(
							`UPDATE buku_kas SET revision = revision + 1, mutation_token = 'aud012-winner'
								 WHERE cabang_id = 'samarinda' AND transaction_id = ?`
						)
						.bind(aud012Tx)
				]);
			}
			return aud012OrigBatch(statements);
		}
	} as unknown as D1Database;
	await assert.rejects(
		voidTransaksiKasir(aud012RaceDb, 'samarinda', aud012Session, checkoutPlatform, aud012Tx),
		(error: { status?: number }) => error.status === 409
	);
	assert.equal(aud012WinnerInjected, true);
	assert.equal(
		await checkoutDb
			.prepare("SELECT COUNT(*) AS n FROM produk_mutasi WHERE referensi_id = ? AND sumber = 'void'")
			.bind(aud012Tx)
			.first<number>('n'),
		0,
		'loser void tidak boleh tulis mutasi void'
	);
	assert.equal(
		await checkoutDb
			.prepare("SELECT stok FROM produk WHERE id = 'checkout-product'")
			.first<number>('stok'),
		aud012StockBefore,
		'loser void tidak boleh restore stok'
	);
	assert.equal(
		await checkoutDb
			.prepare('SELECT COUNT(*) AS n FROM buku_kas WHERE transaction_id = ?')
			.bind(aud012Tx)
			.first<number>('n'),
		1,
		'loser void tidak boleh hapus header'
	);
}
