import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

const now = () => sql`CURRENT_TIMESTAMP`;

export const profil = sqliteTable(
	'profil',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		role: text('role').notNull(),
		username: text('username').notNull(),
		password: text('password').notNull(),
		nama_lengkap: text('nama_lengkap'),
		created_at: text('created_at').default(now()),
		updated_at: text('updated_at').default(now())
	},
	(table) => [uniqueIndex('idx_profil_branch_username').on(table.cabang_id, table.username)]
);

export const authSessions = sqliteTable(
	'auth_sessions',
	{
		id: text('id').primaryKey(),
		cabang_id: text('cabang_id').notNull(),
		user_id: text('user_id').notNull(),
		username: text('username').notNull(),
		role: text('role').notNull(),
		created_at: integer('created_at').notNull(),
		expires_at: integer('expires_at').notNull(),
		unlocked_pages: text('unlocked_pages', { mode: 'json' })
			.$type<string[]>()
			.notNull()
			.default([]),
		unlock_expires_at: integer('unlock_expires_at').notNull().default(0)
	},
	(table) => [
		index('idx_auth_sessions_expires').on(table.expires_at),
		index('idx_auth_sessions_user').on(table.cabang_id, table.user_id)
	]
);
