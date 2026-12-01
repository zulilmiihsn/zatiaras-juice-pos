import { sql } from 'drizzle-orm';
import {
	index,
	integer,
	primaryKey,
	real,
	sqliteTable,
	text,
	uniqueIndex
} from 'drizzle-orm/sqlite-core';

const now = () => sql`CURRENT_TIMESTAMP`;

export const archiveJobs = sqliteTable(
	'archive_jobs',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		before_year: integer('before_year').notNull(),
		cutoff: text('cutoff').notNull(),
		status: text('status').notNull(),
		owner_token: text('owner_token').notNull(),
		lease_expires_at: integer('lease_expires_at').notNull(),
		object_key: text('object_key'),
		checksum: text('checksum'),
		counts: text('counts'),
		created_at: text('created_at').default(now()),
		updated_at: text('updated_at').default(now())
	},
	(table) => [index('idx_archive_jobs_branch_status').on(table.cabang_id, table.status)]
);

export const archiveRestoreJobs = sqliteTable(
	'archive_restore_jobs',
	{
		id: text('id').primaryKey().notNull(),
		cabang_id: text('cabang_id').notNull(),
		archive_id: text('archive_id').notNull(),
		sha256: text('sha256').notNull(),
		expected_bk: integer('expected_bk').notNull(),
		expected_tk: integer('expected_tk').notNull(),
		status: text('status').notNull(),
		created_at: text('created_at').notNull(),
		committed_at: text('committed_at')
	},
	(table) => [
		uniqueIndex('archive_restore_jobs_branch_archive').on(table.cabang_id, table.archive_id)
	]
);

export const archiveRestoreRows = sqliteTable(
	'archive_restore_rows',
	{
		job_id: text('job_id')
			.notNull()
			.references(() => archiveRestoreJobs.id),
		cabang_id: text('cabang_id').notNull(),
		kind: text('kind').notNull(),
		row_id: text('row_id').notNull(),
		data_json: text('data_json').notNull()
	},
	(table) => [
		primaryKey({ columns: [table.job_id, table.kind, table.row_id] }),
		index('archive_restore_rows_branch_job').on(table.cabang_id, table.job_id, table.kind)
	]
);

export const archiveJobItems = sqliteTable(
	'archive_job_items',
	{
		job_id: text('job_id').notNull(),
		cabang_id: text('cabang_id').notNull(),
		buku_kas_id: text('buku_kas_id').notNull(),
		transaction_id: text('transaction_id'),
		revision: integer('revision').notNull().default(0)
	},
	(table) => [
		primaryKey({ columns: [table.job_id, table.buku_kas_id] }),
		index('idx_archive_job_items_job').on(table.job_id)
	]
);

export const ringkasanKasArsipHarian = sqliteTable(
	'ringkasan_kas_arsip_harian',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		archive_id: text('archive_id').notNull(),
		tanggal_wita: text('tanggal_wita').notNull(),
		tipe: text('tipe').notNull(),
		jenis: text('jenis').notNull(),
		metode_bayar: text('metode_bayar'),
		jumlah_transaksi: integer('jumlah_transaksi').notNull().default(0),
		total_nominal: real('total_nominal').notNull().default(0),
		created_at: text('created_at').default(now())
	},
	(table) => [
		index('idx_ringkasan_kas_arsip_branch_tanggal').on(table.cabang_id, table.tanggal_wita),
		index('idx_ringkasan_kas_arsip_archive').on(table.archive_id)
	]
);
