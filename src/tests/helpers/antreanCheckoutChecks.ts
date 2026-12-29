import assert from 'node:assert/strict';
import { branchContext } from '../../lib/server/branchResolver';
import { buildCheckoutStatements } from '../../lib/server/checkout/statementBuilder';
import { listOrderQueue } from '../../lib/server/orderQueue/useCase';
import { executeCheckout } from '../../lib/server/checkout/checkoutUseCase';
import { buildPosQuote } from '../../lib/server/checkout/quoteUseCase';
import { ITEM_OPTION_LIMITS } from '../../lib/server/checkout/utils';
import { signPosPricingToken } from '../../lib/server/posPricingToken';
import { decodeReceiptSnapshot } from '../../lib/utils/receiptSnapshot';
import { db, samarinda } from './antreanFixture';

export async function checkQueueCheckout() {
	// Kolom migrasi aditif tersedia dan legacy nullable.
	const bukuKasCols = (
		(await db.prepare('PRAGMA table_info(buku_kas);').all()) as unknown as {
			results: Array<{ name: string }>;
		}
	).results.map((c) => c.name);
	for (const col of [
		'preparation_state',
		'preparation_started_at',
		'preparation_revision',
		'preparation_completed_at',
		'preparation_completed_by'
	]) {
		assert.ok(bukuKasCols.includes(col), `buku_kas harus punya kolom ${col}`);
	}
	const prepIndex = (
		(await db
			.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='buku_kas'")
			.all()) as unknown as { results: Array<{ name: string }> }
	).results.map((r) => r.name);
	assert.ok(
		prepIndex.some((n) => n.includes('preparation')),
		'buku_kas harus punya index preparation'
	);

	// Statement checkout menulis pending dalam batch yang sama.
	const statements = buildCheckoutStatements({
		db,
		branch: 'samarinda',
		items: [
			{
				id: 'item-antrean-1',
				buku_kas_id: 'bk-antrean-1',
				produk_id: 'produk-jus',
				nama_kustom: null,
				jumlah: 1,
				nominal: 15000,
				harga: 15000,
				product_name: 'Jus Mangga',
				harga_dasar: 15000,
				total_tambahan: 0,
				snapshot_tambahan: null,
				gula: null,
				es: null,
				catatan: null,
				snapshot_hpp: null,
				nominal_hpp: 0,
				transaction_id: 'trx-antrean-1'
			}
		],
		stockDeductions: new Map(),
		ingredientDeductions: new Map(),
		totalAmount: 15000,
		totalQty: 1,
		totalHpp: 0,
		paymentMethod: 'tunai',
		customerName: 'Rina',
		salesDate: '2026-09-28',
		bukuKasId: 'bk-antrean-1',
		transactionId: 'trx-antrean-1',
		createdAt: '2026-09-28T01:00:00.000Z',
		idSesiToko: null,
		idempotencyKey: 'antrean-key-0001',
		requestFingerprint: 'fp-antrean-1',
		receiptSnapshot: null,
		session: { userId: 'owner-antrean', username: 'owner' },
		capabilities: {
			stockTrackingAvailable: false,
			ingredientTrackingAvailable: false,
			idempotencyAvailable: true,
			salesSummaryAvailable: false,
			transactionSnapshotAvailable: true,
			nomorHarianAvailable: true
		},
		stockPolicy: {
			mode: 'tracked',
			revision: 0,
			disabled_at: null,
			reconciled_at: null,
			updated_at: null
		},
		inventoryApplication: 'apply',
		replayDisposition: 'normal'
	});
	assert.ok(statements.length >= 1, 'checkout harus menghasilkan statement header');

	// Checkout kasir end-to-end langsung membuat kartu Diproses.
	await db.batch([
		db.prepare(
			`INSERT INTO produk (id, cabang_id, nama, harga, stok, lacak_stok, lacak_bahan, is_active)
			 VALUES ('antrean-produk', 'samarinda', 'Jus Antrean', 15000, 0, 0, 0, 1)`
		)
	]);
	const checkoutEnv = {
		DB_SAMARINDA_GROUP: db,
		POS_PRICE_SIGNING_KEY: 'antrean-test-key-32-bytes-minimum-abc',
		POS_PRICE_SIGNING_KEY_ID: 'test'
	} as App.Platform['env'];
	const checkoutSource = { product_id: 'antrean-produk', jumlah: 1 };
	const checkoutQuote = await signPosPricingToken(checkoutEnv, {
		kind: 'checkout_quote',
		branch: 'samarinda',
		data: {
			items: [
				{
					source: checkoutSource,
					product_name: 'Jus Antrean',
					product_price: 15000,
					add_ons: [],
					line_total: 15000
				}
			],
			total_amount: 15000,
			total_qty: 1
		},
		ttlMs: 60_000
	});
	await db
		.prepare(
			"INSERT INTO pengaturan (id, cabang_id, kunci, nama_toko, alamat, telepon, instagram, ucapan) VALUES ('settings-antrean', 'samarinda', NULL, 'Toko Saat Checkout', 'Alamat Checkout', '0811000000', '@checkout', 'Terima kasih')"
		)
		.run();
	assert.equal(
		await db
			.prepare('SELECT nama_toko FROM pengaturan WHERE cabang_id = ? AND kunci IS NULL LIMIT 1')
			.bind('samarinda')
			.first<string>('nama_toko'),
		'Toko Saat Checkout'
	);
	const checkoutResult = await executeCheckout({
		db,
		branch: samarinda,
		session: { userId: 'owner-antrean', username: 'owner', role: 'pemilik' },
		platform: { env: checkoutEnv } as App.Platform,
		rawBody: {
			idempotency_key: 'antrean-checkout-e2e-0001',
			metode_bayar: 'tunai',
			cash_received: 15000,
			items: [checkoutSource],
			quote_token: checkoutQuote
		}
	});
	assert.equal(checkoutResult.idempotent, false);
	const checkoutReceipt = decodeReceiptSnapshot(checkoutResult.data.receipt);
	assert.equal(checkoutReceipt?.total_amount, 15_000);
	assert.equal(checkoutReceipt?.cash_received, 15_000);
	assert.equal(checkoutReceipt?.change, 0);
	assert.equal(checkoutReceipt?.settings?.nama_toko, 'Toko Saat Checkout');
	assert.equal(checkoutReceipt?.settings?.alamat, 'Alamat Checkout');
	const storedCheckout = (await db
		.prepare(
			'SELECT preparation_state, preparation_started_at FROM buku_kas WHERE idempotency_key = ? AND cabang_id = ?'
		)
		.bind('antrean-checkout-e2e-0001', 'samarinda')
		.first()) as { preparation_state: string; preparation_started_at: string | null } | null;
	assert.equal(storedCheckout?.preparation_state, 'pending');
	assert.ok(storedCheckout?.preparation_started_at, 'checkout langsung mengisi timestamp proses');
	const processingAfterCheckout = await listOrderQueue(db, samarinda, {
		state: 'processing',
		limit: 100
	});
	assert.ok(
		processingAfterCheckout.items.some(
			(item) => item.idempotency_key === 'antrean-checkout-e2e-0001'
		),
		'order checkout harus tampil di tab Diproses'
	);
	await db
		.prepare(
			"UPDATE pengaturan SET nama_toko = 'Toko Setelah Checkout' WHERE cabang_id = 'samarinda'"
		)
		.run();
	const retryResult = await executeCheckout({
		db,
		branch: samarinda,
		session: { userId: 'owner-antrean', username: 'owner', role: 'pemilik' },
		platform: { env: checkoutEnv } as App.Platform,
		rawBody: {
			idempotency_key: 'antrean-checkout-e2e-0001',
			metode_bayar: 'tunai',
			cash_received: 15000,
			items: [checkoutSource],
			quote_token: checkoutQuote
		}
	});
	assert.equal(retryResult.idempotent, true);
	assert.equal(
		decodeReceiptSnapshot(retryResult.data.receipt)?.settings?.nama_toko,
		'Toko Saat Checkout',
		'retry returns the committed header snapshot, not current settings'
	);
	assert.equal(
		await db
			.prepare('SELECT COUNT(*) AS n FROM buku_kas WHERE idempotency_key = ? AND cabang_id = ?')
			.bind('antrean-checkout-e2e-0001', 'samarinda')
			.first<number>('n'),
		1
	);

	// Nomor antrean harian: transaksi pertama = 1, retry memakai nomor sama.
	assert.equal(checkoutResult.data.nomor_harian, 1);
	assert.equal(retryResult.data.nomor_harian, 1);
	assert.equal(retryResult.data.tanggal_nomor, checkoutResult.data.tanggal_nomor);
	const storedNomor = (await db
		.prepare(
			'SELECT nomor_harian, tanggal_nomor FROM buku_kas WHERE idempotency_key = ? AND cabang_id = ?'
		)
		.bind('antrean-checkout-e2e-0001', 'samarinda')
		.first()) as { nomor_harian?: number; tanggal_nomor?: string } | null;
	assert.equal(storedNomor?.nomor_harian, 1);
	assert.equal(storedNomor?.tanggal_nomor, checkoutResult.data.tanggal_nomor);

	// 10 checkout paralel mendapat nomor unik berurutan (alokasi atomik).
	const parallelResults = await Promise.all(
		Array.from({ length: 10 }, (_, index) =>
			executeCheckout({
				db,
				branch: samarinda,
				session: { userId: 'owner-antrean', username: 'owner', role: 'pemilik' },
				platform: { env: checkoutEnv } as App.Platform,
				rawBody: {
					idempotency_key: `antrean-paralel-${index}`,
					metode_bayar: 'tunai',
					cash_received: 15000,
					items: [checkoutSource],
					quote_token: checkoutQuote
				}
			})
		)
	);
	assert.deepEqual(
		parallelResults.map((r) => r.data.nomor_harian).sort((a, b) => Number(a) - Number(b)),
		[2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
	);

	// Long item options are truncated once, so receipt snapshot and detail row stay identical
	// (restore validation requires exact equality between them).
	const longSource = {
		product_id: 'antrean-produk',
		jumlah: 1,
		gula: 'g'.repeat(40),
		es: 'e'.repeat(40),
		catatan: 'c'.repeat(300)
	};
	const longQuote = await buildPosQuote(
		{ env: checkoutEnv } as App.Platform,
		samarinda,
		{ userId: 'owner-antrean', role: 'pemilik' },
		{ items: [longSource] }
	);
	const longResult = await executeCheckout({
		db,
		branch: samarinda,
		session: { userId: 'owner-antrean', username: 'owner', role: 'pemilik' },
		platform: { env: checkoutEnv } as App.Platform,
		rawBody: {
			idempotency_key: 'antrean-checkout-long-text-0001',
			metode_bayar: 'tunai',
			cash_received: 15000,
			items: [longSource],
			quote_token: longQuote.quote_token
		}
	});
	const longReceiptItem = decodeReceiptSnapshot(longResult.data.receipt)?.items[0];
	const longDetail = (await db
		.prepare(
			`SELECT tk.gula, tk.es, tk.catatan FROM transaksi_kasir tk JOIN buku_kas bk
			 ON bk.id = tk.buku_kas_id AND bk.cabang_id = tk.cabang_id
			 WHERE bk.idempotency_key = ? AND bk.cabang_id = ?`
		)
		.bind('antrean-checkout-long-text-0001', 'samarinda')
		.first()) as { gula: string; es: string; catatan: string } | null;
	assert.equal(longDetail?.catatan.length, ITEM_OPTION_LIMITS.catatan);
	assert.equal(longReceiptItem?.gula, longDetail?.gula);
	assert.equal(longReceiptItem?.es, longDetail?.es);
	assert.equal(longReceiptItem?.catatan, longDetail?.catatan);

	// Item custom (tanpa product_id) boleh dibuat kasir, admin, dan pemilik.
	const customItem = { nama_kustom: 'Item Custom', custom_price: 5000, jumlah: 1 };
	for (const role of ['kasir', 'admin', 'pemilik'] as const) {
		const quote = await buildPosQuote(
			{ env: checkoutEnv } as App.Platform,
			samarinda,
			{ userId: `custom-${role}`, role },
			{ items: [customItem] }
		);
		assert.ok(quote, `item custom ${role}`);
	}

	// Counter terisolasi per cabang: cabang lain mulai dari 1 di tanggal sama.
	await db.batch([
		db.prepare(
			`INSERT INTO produk (id, cabang_id, nama, harga, stok, lacak_stok, lacak_bahan, is_active)
			 VALUES ('antrean-produk-bpp', 'balikpapan', 'Jus Antrean', 15000, 0, 0, 0, 1)`
		)
	]);
	const balikpapanSource = { product_id: 'antrean-produk-bpp', jumlah: 1 };
	const balikpapanQuote = await signPosPricingToken(checkoutEnv, {
		kind: 'checkout_quote',
		branch: 'balikpapan',
		data: {
			items: [
				{
					source: balikpapanSource,
					product_name: 'Jus Antrean',
					product_price: 15000,
					add_ons: [],
					line_total: 15000
				}
			],
			total_amount: 15000,
			total_qty: 1
		},
		ttlMs: 60_000
	});
	const balikpapanResult = await executeCheckout({
		db,
		branch: branchContext('balikpapan'),
		session: { userId: 'owner-antrean', username: 'owner', role: 'pemilik' },
		platform: { env: checkoutEnv } as App.Platform,
		rawBody: {
			idempotency_key: 'antrean-cabang-0001',
			metode_bayar: 'tunai',
			cash_received: 15000,
			items: [balikpapanSource],
			quote_token: balikpapanQuote
		}
	});
	assert.equal(balikpapanResult.data.nomor_harian, 1);
	assert.equal(balikpapanResult.data.tanggal_nomor, checkoutResult.data.tanggal_nomor);

	return { checkoutEnv, checkoutSource, checkoutQuote };
}
