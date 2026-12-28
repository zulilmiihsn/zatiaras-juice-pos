import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync as Database } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { parseArgs, verifyCatalogSchema } from './apply-branch-d1-migration.mjs';
import { applySingleMigrationD1 } from '../src/lib/server/branchD1Migration';

const names = [
	'0057_kiosk_catalog_projection.sql',
	'0058_kiosk_product_photo.sql',
	'0059_antrean_laporan_indexes.sql',
	'0060_kiosk_recipe_projection.sql'
];

test('Balikpapan hanya menerima migrasi katalog yang didukung', () => {
	for (const migration of names) {
		assert.equal(
			parseArgs(['--branch', 'balikpapan', '--migration', migration, '--active-inventory', 'x'])
				.branch,
			'balikpapan'
		);
	}
	assert.throws(() => parseArgs(['--branch', 'balikpapan', '--active-inventory', 'x']));
	assert.throws(() =>
		parseArgs(['--branch', 'lain', '--migration', names[0], '--active-inventory', 'x'])
	);
});

test('verifikasi definisi trigger dan indeks mengikuti tahapan migrasi', async () => {
	const db = new Database(':memory:');
	try {
		db.exec(
			'CREATE TABLE produk (id TEXT, cabang_id TEXT, lacak_stok INTEGER, lacak_bahan INTEGER, is_active INTEGER, gambar TEXT, nama TEXT, harga INTEGER, harga_jumbo INTEGER, stok INTEGER, kategori_id TEXT, tipe TEXT, deskripsi TEXT, ekstra_ids TEXT, created_at TEXT, updated_at TEXT); CREATE TABLE resep_produk (id TEXT, cabang_id TEXT, produk_id TEXT, bahan_id TEXT, porsi TEXT, jumlah_per_item REAL, satuan_resep TEXT, jumlah_dasar_per_item REAL, created_at TEXT, updated_at TEXT); CREATE TABLE buku_kas (cabang_id TEXT, preparation_completed_at TEXT, id TEXT, sumber TEXT, preparation_state TEXT, waktu TEXT);'
		);
		const source = readFileSync('drizzle/0050_kiosk_inventory_fence.sql', 'utf8');
		for (const name of [
			'kiosk_inventory_produk_insert',
			'kiosk_inventory_produk_update',
			'kiosk_inventory_resep_produk_insert',
			'kiosk_inventory_resep_produk_update',
			'kiosk_inventory_resep_produk_delete'
		]) {
			const match = source.match(new RegExp(`CREATE TRIGGER ${name}\\b[\\s\\S]*?\\bEND;`));
			if (!match) throw new Error('Trigger tidak ditemukan');
			db.exec(match[0]);
		}
		const client = {
			query: async (sql: string) => {
				return db.prepare(sql).all();
			}
		};
		const ledger: string[] = [];
		await assert.rejects(verifyCatalogSchema(client, ledger));
		db.exec(
			'CREATE TABLE kiosk_shift_cutover (cabang_id TEXT); CREATE TABLE kiosk_inventory_projection_permit (cabang_id TEXT);'
		);
		await verifyCatalogSchema(client, ledger);
		for (const name of names) {
			for (const statement of readFileSync(`drizzle/${name}`, 'utf8')
				.split('--> statement-breakpoint')
				.map((s) => s.trim())
				.filter(Boolean))
				db.exec(statement);
			ledger.push(name);
			assert.equal((await verifyCatalogSchema(client, ledger)).length, 5);
		}
		db.exec('DROP INDEX idx_buku_kas_manual_wita');
		db.exec(
			"CREATE INDEX idx_buku_kas_manual_wita ON buku_kas (cabang_id, date(datetime(waktu, '+8  hours'))) WHERE coalesce(sumber, '') <> 'pos'"
		);
		await assert.rejects(verifyCatalogSchema(client, ledger));
	} finally {
		db.close();
	}
});

test('shift yang terbuka sebelum batch menggagalkan DDL dan ledger', async () => {
	const db = new Database(':memory:');
	try {
		db.exec(
			'CREATE TABLE sesi_toko (cabang_id TEXT, is_active INTEGER); CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE produk (id INTEGER); CREATE TRIGGER old_trigger BEFORE INSERT ON produk BEGIN SELECT 1; END;'
		);
		let batches = 0;
		const client = {
			query: async (sql: string) => db.prepare(sql).all(),
			batch: async (statements: { sql: string; params?: (string | number | null)[] }[]) => {
				batches++;
				db.exec("INSERT INTO sesi_toko VALUES ('balikpapan', 1)");
				db.exec('BEGIN');
				try {
					const results = statements.map(({ sql, params }) => ({
						results: db.prepare(sql).all(...(params ?? [])),
						success: true
					}));
					db.exec('COMMIT');
					return results;
				} catch (error) {
					db.exec('ROLLBACK');
					throw error;
				}
			}
		};
		await assert.rejects(
			applySingleMigrationD1(client, {
				migrationName: 'test.sql',
				expectedPrefix: [],
				sqlText: 'DROP TRIGGER old_trigger;',
				preconditions: [
					{
						sql: 'SELECT CASE WHEN EXISTS (SELECT 1 FROM sesi_toko WHERE cabang_id = ? AND is_active = 1) THEN abs(-9223372036854775808) ELSE 0 END',
						params: ['balikpapan']
					}
				]
			})
		);
		assert.equal(batches, 1);
		assert.equal(
			db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='old_trigger'").all()
				.length,
			1
		);
		assert.equal(db.prepare('SELECT name FROM d1_migrations').all().length, 0);
	} finally {
		db.close();
	}
});
