import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

export function verifyMigrationLedgerAndStockGuards(db: DatabaseSync): void {
	// 0036: counter harian atomik + guard pasangan nomor/tanggal.
	const first = db
		.prepare(
			`INSERT INTO pos_nomor_harian (cabang_id, tanggal, terakhir) VALUES ('samarinda', '2026-09-29', 1)
		 ON CONFLICT(cabang_id, tanggal) DO UPDATE SET terakhir = terakhir + 1
		 RETURNING terakhir`
		)
		.get() as { terakhir?: number };
	assert.equal(first?.terakhir, 1);
	const second = db
		.prepare(
			`INSERT INTO pos_nomor_harian (cabang_id, tanggal, terakhir) VALUES ('samarinda', '2026-09-29', 1)
		 ON CONFLICT(cabang_id, tanggal) DO UPDATE SET terakhir = terakhir + 1
		 RETURNING terakhir`
		)
		.get() as { terakhir?: number };
	assert.equal(second?.terakhir, 2);
	const otherDay = db
		.prepare(
			`INSERT INTO pos_nomor_harian (cabang_id, tanggal, terakhir) VALUES ('samarinda', '2026-09-30', 1)
		 ON CONFLICT(cabang_id, tanggal) DO UPDATE SET terakhir = terakhir + 1
		 RETURNING terakhir`
		)
		.get() as { terakhir?: number };
	assert.equal(otherDay?.terakhir, 1, 'tanggal baru reset ke 1');
	assert.throws(
		() =>
			db.exec(`INSERT INTO buku_kas (
			id, cabang_id, waktu, sumber, tipe, jenis, nominal, transaction_id,
			nomor_harian, tanggal_nomor
		) VALUES ('bad-nomor', 'samarinda', '2026-09-29', 'pos', 'in',
			'pendapatan_usaha', 1, 'bad-nomor', 1, NULL)`),
		/INVALID_NOMOR_HARIAN/
	);
	assert.throws(
		() =>
			db.exec(`INSERT INTO buku_kas (
			id, cabang_id, waktu, sumber, tipe, jenis, nominal, transaction_id,
			stock_policy_mode, stock_policy_revision, preparation_state
		) VALUES ('bad-prep', 'samarinda', '2026-09-24', 'pos', 'in',
			'pendapatan_usaha', 1, 'bad-prep', 'tracked', 0, 'cooking')`),
		/(?:INVALID_PREPARATION_STATE|CHECK constraint failed)/
	);

	db.exec(`
	INSERT INTO produk (id, cabang_id, nama, harga, stok, lacak_stok) VALUES
		('ledger-product', 'samarinda', 'Ledger Product', 10000, 1, 1),
		('ledger-product-2', 'samarinda', 'Ledger Product 2', 10000, 3, 1),
		('other-product', 'balikpapan', 'Other Product', 10000, 5, 1);
	INSERT INTO buku_kas (
		id, cabang_id, waktu, sumber, tipe, jenis, nominal, jumlah, transaction_id,
		stock_policy_mode, stock_policy_revision, stock_replay_disposition
	) VALUES (
		'ledger-header', 'samarinda', '2026-09-24T00:00:00.000Z', 'pos', 'in',
		'pendapatan_usaha', 10000, 1, 'ledger-transaction', 'tracked', 0, 'normal'
	);
`);

	assert.throws(
		() =>
			db.exec(`INSERT INTO buku_kas (
			id, cabang_id, waktu, sumber, tipe, jenis, nominal, transaction_id,
			stock_policy_mode, stock_policy_revision
		) VALUES ('missing-policy', 'balikpapan', '2026-09-24', 'pos', 'in',
			'pendapatan_usaha', 1, 'missing-policy', NULL, NULL)`),
		/STOCK_POLICY_CONFLICT/
	);

	db.exec(`INSERT INTO stock_policy (
	cabang_id, mode, revision, disabled_at, updated_at, updated_by, updated_by_role
) VALUES ('balikpapan', 'ignored', 1, '2026-09-24', '2026-09-24', 'owner', 'pemilik')`);
	assert.throws(
		() =>
			db.exec(`INSERT INTO buku_kas (
			id, cabang_id, waktu, sumber, tipe, jenis, nominal, transaction_id,
			stock_policy_mode, stock_policy_revision
		) VALUES ('stale-policy', 'balikpapan', '2026-09-24', 'pos', 'in',
			'pendapatan_usaha', 1, 'stale-policy', 'tracked', 0)`),
		/STOCK_POLICY_CONFLICT/
	);
	db.exec(`INSERT INTO buku_kas (
	id, cabang_id, waktu, sumber, tipe, jenis, nominal, transaction_id,
	stock_policy_mode, stock_policy_revision, restored_from_archive
) VALUES ('restored-policy', 'balikpapan', '2026-09-24', 'pos', 'in',
	'pendapatan_usaha', 1, 'restored-policy', NULL, NULL, 1)`);

	db.exec(`INSERT INTO produk_mutasi (
	id, cabang_id, produk_id, delta_jumlah, stok_setelah, sumber, referensi_id, dibuat_oleh
) VALUES ('pm-pos', 'samarinda', 'ledger-product', -1, 0, 'pos', 'ledger-transaction', 'kasir')`);
	assert.equal(db.prepare("SELECT stok FROM produk WHERE id='ledger-product'").get()?.stok, 0);
	assert.throws(
		() =>
			db.exec(`INSERT INTO produk_mutasi (
			id, cabang_id, produk_id, delta_jumlah, stok_setelah, sumber, referensi_id
		) VALUES ('pm-cross-branch', 'samarinda', 'other-product', -1, 4, 'pos', 'cross')`),
		/(?:PRODUCT_MUTATION_PRODUCT_MISMATCH|INVALID_PRODUCT_POS_MUTATION)/
	);
	assert.throws(
		() =>
			db.exec(`INSERT INTO produk_mutasi (
			id, cabang_id, produk_id, delta_jumlah, stok_setelah, sumber, referensi_id
		) VALUES ('pm-partial', 'samarinda', 'ledger-product', 2, 2, 'void', 'ledger-transaction')`),
		/PRODUCT_VOID_MISMATCH/
	);
	db.exec(`INSERT INTO produk_mutasi (
	id, cabang_id, produk_id, delta_jumlah, stok_setelah, sumber, referensi_id, dibuat_oleh
) VALUES ('pm-void', 'samarinda', 'ledger-product', 1, 1, 'void', 'ledger-transaction', 'owner')`);
	assert.equal(db.prepare("SELECT stok FROM produk WHERE id='ledger-product'").get()?.stok, 1);

	db.exec(`INSERT INTO produk_mutasi (
	id, cabang_id, produk_id, delta_jumlah, stok_setelah, sumber, referensi_id
) VALUES ('pm-pos-two', 'samarinda', 'ledger-product-2', -2, 1, 'pos', 'ledger-transaction-2')`);
	for (const [id, delta, stock] of [
		['pm-void-partial', 1, 2],
		['pm-void-excess', 3, 4]
	] as const) {
		assert.throws(
			() =>
				db
					.prepare(
						`INSERT INTO produk_mutasi (
						id, cabang_id, produk_id, delta_jumlah, stok_setelah, sumber, referensi_id
					) VALUES (?, 'samarinda', 'ledger-product-2', ?, ?, 'void', 'ledger-transaction-2')`
					)
					.run(id, delta, stock),
			/PRODUCT_VOID_MISMATCH/
		);
	}

	db.exec(
		`INSERT INTO produk_mutasi (id,cabang_id,produk_id,delta_jumlah,stok_setelah,sumber,referensi_id)
	 VALUES ('pm-last-a','samarinda','ledger-product',-1,0,'pos','last-a')`
	);
	assert.throws(
		() =>
			db.exec(
				`INSERT INTO produk_mutasi (id,cabang_id,produk_id,delta_jumlah,stok_setelah,sumber,referensi_id)
			 VALUES ('pm-last-b','samarinda','ledger-product',-1,0,'pos','last-b')`
			),
		/PRODUCT_STOCK_MISMATCH/,
		'next contender must fail specifically on stock balance guard'
	);
	assert.equal(db.prepare("SELECT stok FROM produk WHERE id='ledger-product'").get()?.stok, 0);
}
