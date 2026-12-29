import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import {
	applySingleMigrationD1,
	catalogPreconditions,
	catalogTriggerPreconditions
} from '../../lib/server/branchD1Migration.ts';
import type { D1RestClient, D1Statement, SqlParam } from '../../lib/server/legacyD1Import.ts';
import type { LegacySnapshot } from '../../lib/server/legacyMigrationSnapshot.ts';
import { createTestD1 } from './testD1';

export function wrapLocalD1(db: Awaited<ReturnType<typeof createTestD1>>['db']): D1RestClient {
	return {
		async query(sql: string, params?: SqlParam[]) {
			const stmt = params?.length ? db.prepare(sql).bind(...params) : db.prepare(sql);
			const res = await stmt.all();
			return (res.results ?? []) as Record<string, unknown>[];
		},
		async batch(statements: D1Statement[]) {
			const prepared = statements.map((s) =>
				s.params?.length ? db.prepare(s.sql).bind(...s.params) : db.prepare(s.sql)
			);
			const results = await db.batch(prepared);
			return results.map((r) => ({
				results: (r.results ?? []) as Record<string, unknown>[],
				success: Boolean(r.success)
			}));
		}
	};
}

export function makeLegacySnapshot(): LegacySnapshot {
	return {
		headers: [
			{
				id: 'h1',
				transaction_id: 'tx-1',
				amount: 25000,
				waktu: '2026-11-24T03:00:00.000Z',
				created_at: '2026-11-24T03:00:00.000Z',
				sumber: 'pos',
				tipe: 'in',
				jenis: 'pendapatan_usaha',
				payment_method: 'tunai',
				qty: 2,
				description: 'Penjualan POS',
				customer_name: null,
				id_sesi_toko: 's1'
			},
			{
				id: 'h2',
				transaction_id: 'tx-2',
				amount: 18000,
				waktu: '2026-11-24T05:00:00.000Z',
				created_at: '2026-11-24T05:00:00.000Z',
				sumber: 'pos',
				tipe: 'in',
				jenis: 'pendapatan_usaha',
				payment_method: 'non-tunai',
				qty: 1,
				description: 'Penjualan POS',
				customer_name: 'Pelanggan',
				id_sesi_toko: 's1'
			}
		],
		details: [
			{
				id: 'd1',
				buku_kas_id: 'h1',
				transaction_id: 'tx-1',
				produk_id: 'p1',
				custom_name: null,
				qty: 2,
				price: 12500,
				amount: 25000,
				created_at: '2026-11-24T03:00:00.000Z'
			},
			{
				id: 'd2',
				buku_kas_id: 'h2',
				transaction_id: 'tx-2',
				produk_id: null,
				custom_name: 'Jus Custom',
				qty: 1,
				price: 18000,
				amount: 18000,
				created_at: '2026-11-24T05:00:00.000Z'
			}
		],
		sessions: [
			{
				id: 's1',
				opening_cash: 100000,
				opening_time: '2026-11-24T01:00:00.000Z',
				closing_time: '2026-11-24T13:00:00.000Z'
			}
		],
		products: [{ id: 'p1', name: 'Jus Alpukat' }],
		orphanDetails: 0
	};
}

export async function verifyShiftGuardMigrationRaces(
	db: Awaited<ReturnType<typeof createTestD1>>['db']
): Promise<void> {
	await db.prepare('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL)').run();
	const underlying = wrapLocalD1(db);
	const original = await underlying.query(
		"SELECT sql FROM sqlite_master WHERE name = 'kiosk_inventory_produk_insert'"
	);
	const triggerDefinitions = async () =>
		(await underlying.query(
			"SELECT name, sql FROM sqlite_master WHERE type='trigger' AND name IN ('kiosk_inventory_produk_insert','kiosk_inventory_produk_update','kiosk_inventory_resep_produk_insert','kiosk_inventory_resep_produk_update','kiosk_inventory_resep_produk_delete')"
		)) as { name: string; sql: string }[];
	for (const failure of [
		'SELECT abs(-9223372036854775808)',
		'INSERT INTO d1_migrations (missing_column) VALUES (1)'
	]) {
		await assert.rejects(
			underlying.batch([{ sql: 'DROP TRIGGER kiosk_inventory_produk_insert' }, { sql: failure }])
		);
		assert.deepEqual(
			await underlying.query(
				"SELECT sql FROM sqlite_master WHERE name = 'kiosk_inventory_produk_insert'"
			),
			original
		);
		assert.deepEqual(await underlying.query('SELECT name FROM d1_migrations'), []);
	}
	const options = {
		migrationName: '0057_kiosk_catalog_projection.sql',
		sqlText: readFileSync('drizzle/0057_kiosk_catalog_projection.sql', 'utf8'),
		expectedPrefix: [],
		preconditions: [
			{
				sql: 'SELECT CASE WHEN EXISTS (SELECT 1 FROM sesi_toko WHERE cabang_id = ? AND is_active = 1) THEN abs(-9223372036854775808) ELSE 0 END',
				params: ['balikpapan']
			},
			{
				sql: 'SELECT CASE WHEN (SELECT json_group_array(name) FROM (SELECT name FROM d1_migrations ORDER BY id)) = ? THEN 0 ELSE abs(-9223372036854775808) END',
				params: ['[]']
			},
			...catalogPreconditions(),
			...catalogTriggerPreconditions(await triggerDefinitions())
		],
		postconditions: [
			{ sql: 'EXPLAIN INSERT INTO produk DEFAULT VALUES' },
			{ sql: 'EXPLAIN UPDATE produk SET id = id' }
		]
	};
	const race: D1RestClient = {
		query: underlying.query,
		async batch(statements) {
			await db
				.prepare(
					"INSERT INTO sesi_toko(id,cabang_id,waktu_buka,is_active,kas_awal) VALUES('race','balikpapan','2026-12-19',1,0)"
				)
				.run();
			return underlying.batch(statements);
		}
	};
	await assert.rejects(applySingleMigrationD1(race, options));
	assert.deepEqual(
		await underlying.query(
			"SELECT sql FROM sqlite_master WHERE name = 'kiosk_inventory_produk_insert'"
		),
		original
	);
	assert.deepEqual(await underlying.query('SELECT name FROM d1_migrations'), []);
	await db.prepare("UPDATE sesi_toko SET is_active = 0 WHERE id = 'race'").run();
	const ledgerRace: D1RestClient = {
		query: underlying.query,
		async batch(statements) {
			await db.prepare("INSERT INTO d1_migrations(name) VALUES('concurrent.sql')").run();
			return underlying.batch(statements);
		}
	};
	await assert.rejects(applySingleMigrationD1(ledgerRace, options));
	assert.deepEqual(
		await underlying.query(
			"SELECT sql FROM sqlite_master WHERE name = 'kiosk_inventory_produk_insert'"
		),
		original
	);
	await db.prepare("DELETE FROM d1_migrations WHERE name = 'concurrent.sql'").run();
	const triggerRace: D1RestClient = {
		query: underlying.query,
		async batch(statements) {
			await db.prepare('DROP TRIGGER kiosk_inventory_produk_insert').run();
			return underlying.batch(statements);
		}
	};
	await assert.rejects(applySingleMigrationD1(triggerRace, options));
	assert.deepEqual(await underlying.query('SELECT name FROM d1_migrations'), []);
	await db.prepare(String(original[0].sql)).run();
	let calls = 0;
	const lost: D1RestClient = {
		query: underlying.query,
		async batch(statements) {
			calls++;
			await underlying.batch(statements);
			throw new Error('Respons hilang setelah commit');
		}
	};
	await assert.rejects(applySingleMigrationD1(lost, options));
	assert.equal((await applySingleMigrationD1(lost, options)).status, 'already_applied');
	assert.equal(calls, 1);
	const next = {
		...options,
		migrationName: '0058_kiosk_product_photo.sql',
		sqlText: readFileSync('drizzle/0058_kiosk_product_photo.sql', 'utf8'),
		expectedPrefix: [options.migrationName],
		preconditions: [
			...options.preconditions.slice(0, 1),
			{ ...options.preconditions[1], params: [JSON.stringify([options.migrationName])] },
			...catalogPreconditions(),
			...catalogTriggerPreconditions(await triggerDefinitions())
		]
	};
	assert.equal((await applySingleMigrationD1(underlying, next)).status, 'applied');
}
