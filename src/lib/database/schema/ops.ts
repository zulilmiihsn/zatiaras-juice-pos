import { sql } from 'drizzle-orm';
import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

const now = () => sql`CURRENT_TIMESTAMP`;

export const pengaturan = sqliteTable(
	'pengaturan',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		kunci: text('kunci'),
		nilai: text('nilai'),
		pin: text('pin'),
		pin_hash: text('pin_hash'),
		halaman_terkunci: text('halaman_terkunci', { mode: 'json' }).$type<string[]>().default([]),
		nama_toko: text('nama_toko'),
		alamat: text('alamat'),
		telepon: text('telepon'),
		instagram: text('instagram'),
		ucapan: text('ucapan'),
		created_at: text('created_at').default(now()),
		updated_at: text('updated_at').default(now())
	},
	(table) => [
		index('idx_pengaturan_branch').on(table.cabang_id),
		uniqueIndex('idx_pengaturan_branch_kunci').on(table.cabang_id, table.kunci),
		uniqueIndex('idx_pengaturan_branch_main')
			.on(table.cabang_id)
			.where(sql`${table.kunci} IS NULL`)
	]
);

export const auditLogs = sqliteTable(
	'audit_logs',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		actor_user_id: text('actor_user_id'),
		actor_username: text('actor_username'),
		actor_role: text('actor_role'),
		action: text('action').notNull(),
		entity_type: text('entity_type').notNull(),
		entity_id: text('entity_id'),
		transaction_id: text('transaction_id'),
		amount: real('amount'),
		metadata: text('metadata'),
		ip_hash: text('ip_hash'),
		created_at: text('created_at').default(now())
	},
	(table) => [
		index('idx_audit_logs_branch_created').on(table.cabang_id, table.created_at),
		index('idx_audit_logs_branch_action').on(table.cabang_id, table.action),
		index('idx_audit_logs_branch_transaction').on(table.cabang_id, table.transaction_id)
	]
);

export const rateLimits = sqliteTable(
	'rate_limits',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		identifier: text('identifier').notNull(),
		count: integer('count').notNull(),
		reset_at: integer('reset_at').notNull(),
		updated_at: integer('updated_at').notNull()
	},
	(table) => [
		index('idx_rate_limits_cabang_identifier').on(table.cabang_id, table.identifier),
		index('idx_rate_limits_reset').on(table.reset_at)
	]
);

export const errorEvents = sqliteTable(
	'error_events',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		source: text('source').notNull(),
		message: text('message').notNull(),
		stack: text('stack'),
		status: integer('status'),
		context: text('context'),
		user_id: text('user_id'),
		role: text('role'),
		created_at: text('created_at').default(now())
	},
	(table) => [
		index('idx_error_events_branch_created').on(table.cabang_id, table.created_at),
		index('idx_error_events_branch_source').on(table.cabang_id, table.source)
	]
);

export const requestMetrics = sqliteTable(
	'request_metrics',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		method: text('method').notNull(),
		path: text('path').notNull(),
		status: integer('status').notNull(),
		duration_ms: real('duration_ms').notNull(),
		db_meta: text('db_meta'),
		user_id: text('user_id'),
		role: text('role'),
		created_at: text('created_at').default(now())
	},
	(table) => [
		index('idx_request_metrics_branch_created').on(table.cabang_id, table.created_at),
		index('idx_request_metrics_branch_path').on(table.cabang_id, table.path)
	]
);

export const d1BackupRuns = sqliteTable(
	'd1_backup_runs',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		database_name: text('database_name').notNull(),
		operation: text('operation').notNull(),
		status: text('status').notNull(),
		file_path: text('file_path'),
		file_size_bytes: integer('file_size_bytes'),
		message: text('message'),
		started_at: text('started_at').notNull(),
		finished_at: text('finished_at')
	},
	(table) => [
		index('idx_d1_backup_runs_branch_started').on(table.cabang_id, table.started_at),
		index('idx_d1_backup_runs_db_started').on(table.database_name, table.started_at)
	]
);

export const auditLogOutbox = sqliteTable(
	'audit_log_outbox',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		payload: text('payload').notNull(),
		attempt_count: integer('attempt_count').notNull().default(0),
		last_error: text('last_error'),
		created_at: text('created_at').notNull(),
		updated_at: text('updated_at').notNull()
	},
	(table) => [index('idx_audit_log_outbox_branch_created').on(table.cabang_id, table.created_at)]
);

export const auditLogQuarantine = sqliteTable(
	'audit_log_quarantine',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		payload: text('payload').notNull(),
		reason: text('reason'),
		attempt_count: integer('attempt_count').notNull().default(0),
		created_at: text('created_at').default(now()),
		quarantined_at: text('quarantined_at').default(now())
	},
	(table) => [index('idx_audit_log_quarantine_branch').on(table.cabang_id)]
);
