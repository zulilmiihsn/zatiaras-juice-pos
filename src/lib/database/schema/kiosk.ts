import { sql } from 'drizzle-orm';
import {
	check,
	index,
	integer,
	real,
	sqliteTable,
	text,
	uniqueIndex
} from 'drizzle-orm/sqlite-core';

const now = () => sql`CURRENT_TIMESTAMP`;

export const sesiToko = sqliteTable(
	'sesi_toko',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		kas_awal: real('kas_awal').notNull(),
		waktu_buka: text('waktu_buka').notNull(),
		waktu_tutup: text('waktu_tutup'),
		is_active: integer('is_active', { mode: 'boolean' }).default(true),
		kiosk_managed: integer('kiosk_managed').notNull().default(0),
		created_at: text('created_at').default(now()),
		updated_at: text('updated_at').default(now())
	},
	(table) => [
		index('idx_sesi_toko_branch_active').on(table.cabang_id, table.is_active),
		index('idx_sesi_toko_branch_opening').on(table.cabang_id, table.waktu_buka),
		// Satu sesi aktif per cabang. Baris nonaktif/NULL tak dibatasi.
		uniqueIndex('idx_sesi_toko_branch_single_active')
			.on(table.cabang_id)
			.where(sql`${table.is_active} = 1`),
		check('chk_sesi_toko_kiosk_managed', sql`${table.kiosk_managed} IN (0, 1)`)
	]
);

/** Penanda cabang yang shift dan proyeksi stoknya dikelola Durable Object kiosk. */
export const kioskShiftCutover = sqliteTable(
	'kiosk_shift_cutover',
	{
		cabang_id: text('cabang_id').primaryKey()
	},
	(table) => [
		check(
			'chk_kiosk_shift_cutover_cabang',
			sql`${table.cabang_id} IN ('samarinda','balikpapan','berau')`
		)
	]
);

/** Izin sementara di dalam batch proyeksi atomik kiosk ke D1. */
export const kioskInventoryProjectionPermit = sqliteTable('kiosk_inventory_projection_permit', {
	cabang_id: text('cabang_id')
		.primaryKey()
		.references(() => kioskShiftCutover.cabang_id)
});

export const kioskStockPolicyProjectionPermit = sqliteTable(
	'kiosk_stock_policy_projection_permit',
	{
		cabang_id: text('cabang_id')
			.primaryKey()
			.references(() => kioskShiftCutover.cabang_id)
	}
);
