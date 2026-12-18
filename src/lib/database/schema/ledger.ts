import { sql } from 'drizzle-orm';
import {
	check,
	foreignKey,
	index,
	integer,
	primaryKey,
	real,
	sqliteTable,
	text,
	unique,
	uniqueIndex
} from 'drizzle-orm/sqlite-core';

const now = () => sql`CURRENT_TIMESTAMP`;

export const posImporSupabase = sqliteTable(
	'pos_impor_supabase',
	{
		cabang_id: text('cabang_id').notNull(),
		buku_kas_id: text('buku_kas_id').notNull(),
		transaction_id: text('transaction_id').notNull()
	},
	(t) => [
		primaryKey({ columns: [t.cabang_id, t.buku_kas_id] }),
		unique('pos_impor_tx').on(t.cabang_id, t.transaction_id)
	]
);

export const bukuKas = sqliteTable(
	'buku_kas',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		waktu: text('waktu').notNull(),
		sumber: text('sumber').notNull(),
		tipe: text('tipe').notNull(),
		jenis: text('jenis').notNull(),
		nominal: real('nominal').notNull(),
		jumlah: integer('jumlah'),
		deskripsi: text('deskripsi'),
		nama_pelanggan: text('nama_pelanggan'),
		metode_bayar: text('metode_bayar'),
		transaction_id: text('transaction_id'),
		nomor_harian: integer('nomor_harian'),
		tanggal_nomor: text('tanggal_nomor'),
		idempotency_key: text('idempotency_key'),
		request_fingerprint: text('request_fingerprint'),
		receipt_snapshot: text('receipt_snapshot'),
		stock_policy_mode: text('stock_policy_mode', { enum: ['tracked', 'ignored'] }),
		stock_policy_revision: integer('stock_policy_revision'),
		stock_replay_disposition: text('stock_replay_disposition', {
			enum: ['normal', 'stale_to_ignored', 'owner_approved_current', 'owner_approved_after_recount']
		}),
		preparation_state: text('preparation_state', { enum: ['pending', 'done'] }),
		preparation_started_at: text('preparation_started_at'),
		preparation_revision: integer('preparation_revision').notNull().default(0),
		preparation_completed_at: text('preparation_completed_at'),
		preparation_completed_by: text('preparation_completed_by'),
		restored_from_archive: integer('restored_from_archive', { mode: 'boolean' })
			.notNull()
			.default(false),
		revision: integer('revision').notNull().default(0),
		mutation_token: text('mutation_token'),
		id_sesi_toko: text('id_sesi_toko'),
		created_at: text('created_at').default(now()),
		updated_at: text('updated_at').default(now())
	},
	(table) => [
		index('idx_buku_kas_branch_waktu').on(table.cabang_id, table.waktu),
		index('idx_buku_kas_branch_waktu_id').on(table.cabang_id, table.waktu, table.id),
		index('idx_buku_kas_branch_transaction').on(table.cabang_id, table.transaction_id),
		index('idx_buku_kas_branch_sesi').on(table.cabang_id, table.id_sesi_toko),
		index('idx_buku_kas_branch_preparation').on(
			table.cabang_id,
			table.preparation_state,
			table.waktu,
			table.id
		),
		index('idx_buku_kas_pos_done_recent')
			.on(table.cabang_id, table.preparation_completed_at, table.id)
			.where(sql`${table.sumber} = 'pos' AND ${table.preparation_state} = 'done'`),
		index('idx_buku_kas_manual_wita')
			.on(table.cabang_id, sql`date(datetime(${table.waktu}, '+8 hours'))`)
			.where(sql`coalesce(${table.sumber}, '') <> 'pos'`),
		uniqueIndex('idx_buku_kas_cabang_idempotency').on(table.cabang_id, table.idempotency_key),
		// Target FK komposit transaksi_kasir (ADR 0003); id sudah unik, ini syarat SQLite untuk FK.
		uniqueIndex('idx_buku_kas_cabang_id_unique').on(table.cabang_id, table.id),
		uniqueIndex('idx_buku_kas_cabang_tanggal_nomor').on(
			table.cabang_id,
			table.tanggal_nomor,
			table.nomor_harian
		),
		check(
			'chk_buku_kas_nomor_harian',
			sql`${table.nomor_harian} IS NULL OR ${table.nomor_harian} >= 1`
		),
		check(
			'chk_buku_kas_nomor_pair',
			sql`(${table.nomor_harian} IS NULL) = (${table.tanggal_nomor} IS NULL)`
		),
		check(
			'chk_buku_kas_stock_policy_mode',
			sql`${table.stock_policy_mode} IS NULL OR ${table.stock_policy_mode} IN ('tracked', 'ignored')`
		),
		check(
			'chk_buku_kas_stock_policy_revision',
			sql`${table.stock_policy_revision} IS NULL OR ${table.stock_policy_revision} >= 0`
		),
		check(
			'chk_buku_kas_stock_policy_pair',
			sql`(${table.stock_policy_mode} IS NULL) = (${table.stock_policy_revision} IS NULL)`
		),
		check(
			'chk_buku_kas_stock_replay_disposition',
			sql`${table.stock_replay_disposition} IS NULL OR ${table.stock_replay_disposition} IN ('normal', 'stale_to_ignored', 'owner_approved_current', 'owner_approved_after_recount')`
		),
		check(
			'chk_buku_kas_preparation_state',
			sql`${table.preparation_state} IS NULL OR ${table.preparation_state} IN ('pending', 'done')`
		),
		check('chk_buku_kas_preparation_revision', sql`${table.preparation_revision} >= 0`),
		check('chk_buku_kas_restored_from_archive', sql`${table.restored_from_archive} IN (0, 1)`)
	]
);

/** Counter nomor antrean harian POS per cabang + tanggal WITA. Satu sumber alokasi. */
export const posNomorHarian = sqliteTable(
	'pos_nomor_harian',
	{
		cabang_id: text('cabang_id').notNull(),
		tanggal: text('tanggal').notNull(),
		terakhir: integer('terakhir').notNull().default(0)
	},
	(table) => [primaryKey({ columns: [table.cabang_id, table.tanggal] })]
);

export const posVoidMarkers = sqliteTable(
	'pos_void_markers',
	{
		cabang_id: text('cabang_id').notNull(),
		transaction_id: text('transaction_id').notNull(),
		idempotency_key: text('idempotency_key'),
		request_fingerprint: text('request_fingerprint'),
		actor: text('actor'),
		created_at: text('created_at').default(now())
	},
	(table) => [
		primaryKey({ columns: [table.cabang_id, table.transaction_id] }),
		index('idx_pos_void_markers_branch_key').on(table.cabang_id, table.idempotency_key)
	]
);

export const transaksiKasir = sqliteTable(
	'transaksi_kasir',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		buku_kas_id: text('buku_kas_id').notNull(),
		produk_id: text('produk_id'),
		nama_kustom: text('nama_kustom'),
		jumlah: integer('jumlah').notNull(),
		nominal: real('nominal').notNull(),
		harga: real('harga'),
		nama_produk: text('nama_produk'),
		harga_dasar: real('harga_dasar'),
		total_tambahan: real('total_tambahan').default(0),
		snapshot_tambahan: text('snapshot_tambahan'),
		gula: text('gula'),
		es: text('es'),
		catatan: text('catatan'),
		snapshot_hpp: text('snapshot_hpp'),
		nominal_hpp: real('nominal_hpp').default(0),
		transaction_id: text('transaction_id'),
		created_at: text('created_at').default(now()),
		updated_at: text('updated_at').default(now())
	},
	(table) => [
		index('idx_transaksi_kasir_branch_created').on(table.cabang_id, table.created_at),
		index('idx_transaksi_kasir_branch_created_id').on(table.cabang_id, table.created_at, table.id),
		index('idx_transaksi_kasir_branch_transaction').on(table.cabang_id, table.transaction_id),
		index('idx_transaksi_kasir_branch_buku').on(table.cabang_id, table.buku_kas_id),
		// Detail wajib menunjuk header pada cabang yang sama; tanpa cascade agar tak ada hapus diam-diam.
		foreignKey({
			columns: [table.cabang_id, table.buku_kas_id],
			foreignColumns: [bukuKas.cabang_id, bukuKas.id]
		})
	]
);

export const dailySalesSummary = sqliteTable(
	'ringkasan_penjualan_harian',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		tanggal_penjualan: text('tanggal_penjualan').notNull(),
		jumlah_transaksi: integer('jumlah_transaksi').notNull().default(0),
		jumlah_item: integer('jumlah_item').notNull().default(0),
		penjualan_kotor: real('penjualan_kotor').notNull().default(0),
		penjualan_tunai: real('penjualan_tunai').notNull().default(0),
		penjualan_nontunai: real('penjualan_nontunai').notNull().default(0),
		total_hpp: real('total_hpp').notNull().default(0),
		created_at: text('created_at').default(now()),
		updated_at: text('updated_at').default(now())
	},
	(table) => [
		uniqueIndex('idx_daily_sales_branch_date').on(table.cabang_id, table.tanggal_penjualan)
	]
);

export const dailyProductSales = sqliteTable(
	'penjualan_produk_harian',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		tanggal_penjualan: text('tanggal_penjualan').notNull(),
		produk_id: text('produk_id').notNull(),
		nama_produk: text('nama_produk').notNull(),
		jumlah: integer('jumlah').notNull().default(0),
		penjualan_kotor: real('penjualan_kotor').notNull().default(0),
		penjualan_tunai: real('penjualan_tunai').notNull().default(0),
		penjualan_nontunai: real('penjualan_nontunai').notNull().default(0),
		jumlah_transaksi: integer('jumlah_transaksi').notNull().default(0),
		created_at: text('created_at').default(now()),
		updated_at: text('updated_at').default(now())
	},
	(table) => [
		uniqueIndex('idx_daily_product_sales_unique').on(
			table.cabang_id,
			table.tanggal_penjualan,
			table.produk_id
		),
		index('idx_daily_product_sales_branch_date').on(table.cabang_id, table.tanggal_penjualan),
		index('idx_daily_product_sales_branch_product').on(table.cabang_id, table.produk_id)
	]
);
