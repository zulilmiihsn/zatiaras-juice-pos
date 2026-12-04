import { sql } from 'drizzle-orm';
import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

const now = () => sql`CURRENT_TIMESTAMP`;

export const produk = sqliteTable(
	'produk',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		nama: text('nama').notNull(),
		harga: real('harga').notNull(),
		harga_jumbo: real('harga_jumbo'),
		stok: integer('stok').default(0),
		lacak_stok: integer('lacak_stok', { mode: 'boolean' }).default(false),
		lacak_bahan: integer('lacak_bahan', { mode: 'boolean' }).default(false),
		gambar: text('gambar'),
		kategori_id: text('kategori_id'),
		tipe: text('tipe').default('minuman'),
		deskripsi: text('deskripsi'),
		ekstra_ids: text('ekstra_ids', { mode: 'json' }).$type<Array<string | number>>().default([]),
		is_active: integer('is_active', { mode: 'boolean' }).default(true),
		created_at: text('created_at').default(now()),
		updated_at: text('updated_at').default(now())
	},
	(table) => [
		index('idx_produk_branch_created').on(table.cabang_id, table.created_at),
		index('idx_produk_branch_kategori').on(table.cabang_id, table.kategori_id)
	]
);

export const hppSettings = sqliteTable(
	'pengaturan_hpp',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		sewa_bulanan: real('sewa_bulanan').notNull().default(0),
		listrik_bulanan: real('listrik_bulanan').notNull().default(0),
		air_bulanan: real('air_bulanan').notNull().default(0),
		gaji_bulanan: real('gaji_bulanan').notNull().default(0),
		lainnya_bulanan: real('lainnya_bulanan').notNull().default(0),
		rincian_biaya: text('rincian_biaya'),
		target_item_bulanan: integer('target_item_bulanan').notNull().default(1000),
		created_at: text('created_at').default(now()),
		updated_at: text('updated_at').default(now())
	},
	(table) => [index('idx_hpp_settings_branch').on(table.cabang_id)]
);

export const resepProduk = sqliteTable(
	'resep_produk',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		produk_id: text('produk_id').notNull(),
		bahan_id: text('bahan_id').notNull(),
		porsi: text('porsi').default('reguler'),
		jumlah_per_item: real('jumlah_per_item').notNull(),
		satuan_resep: text('satuan_resep'),
		jumlah_dasar_per_item: real('jumlah_dasar_per_item'),
		created_at: text('created_at').default(now()),
		updated_at: text('updated_at').default(now())
	},
	(table) => [
		index('idx_resep_produk_branch_product').on(table.cabang_id, table.produk_id),
		index('idx_resep_produk_branch_bahan').on(table.cabang_id, table.bahan_id),
		uniqueIndex('idx_resep_produk_product_bahan_porsi').on(
			table.cabang_id,
			table.produk_id,
			table.bahan_id,
			table.porsi
		)
	]
);

export const kategori = sqliteTable(
	'kategori',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		nama: text('nama').notNull(),
		deskripsi: text('deskripsi'),
		is_active: integer('is_active', { mode: 'boolean' }).default(true),
		created_at: text('created_at').default(now()),
		updated_at: text('updated_at').default(now())
	},
	(table) => [index('idx_kategori_branch_created').on(table.cabang_id, table.created_at)]
);

export const tambahan = sqliteTable(
	'tambahan',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		nama: text('nama').notNull(),
		harga: real('harga').notNull(),
		bahan_id: text('bahan_id'),
		jumlah_bahan: real('jumlah_bahan'),
		satuan_resep: text('satuan_resep'),
		jumlah_dasar_per_item: real('jumlah_dasar_per_item'),
		is_active: integer('is_active', { mode: 'boolean' }).default(true),
		created_at: text('created_at').default(now()),
		updated_at: text('updated_at').default(now())
	},
	(table) => [
		index('idx_tambahan_branch_created').on(table.cabang_id, table.created_at),
		index('idx_tambahan_branch_bahan').on(table.cabang_id, table.bahan_id)
	]
);
