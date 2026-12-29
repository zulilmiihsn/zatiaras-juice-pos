import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getTableColumns, getTableName } from 'drizzle-orm';
import * as drizzleSchema from '../../lib/database/schema';

export const statementsOf = (migrationsDir: string, file: string) =>
	readFileSync(join(migrationsDir, file), 'utf8')
		.split('--> statement-breakpoint')
		.map((s) => s.trim())
		.filter(Boolean);

const plain = (rows: unknown[]) => JSON.parse(JSON.stringify(rows));

export function playMigrationsBefore(
	migrationsDir: string,
	files: string[],
	stopBefore: string
): DatabaseSync {
	const target = new DatabaseSync(':memory:');
	for (const file of files) {
		if (file === stopBefore) break;
		for (const stmt of statementsOf(migrationsDir, file)) target.exec(stmt);
	}
	return target;
}

// 0045: FK transaksi_kasir -> buku_kas lewat rebuild tabel. Kontraknya: tidak ada baris yang
// berubah atau hilang, dan data tidak konsisten menggagalkan migrasi, bukan dibuang diam-diam.
export function verifyFkMigration0045(migrationsDir: string, files: string[]): void {
	const FK_MIGRATION = '0045_transaksi_kasir_fk_buku_kas.sql';
	const playBefore = (stopBefore: string) => playMigrationsBefore(migrationsDir, files, stopBefore);
	const snapshotKasir = (target: DatabaseSync) => ({
		rows: plain(target.prepare('SELECT * FROM transaksi_kasir ORDER BY id').all()),
		columns: plain(target.prepare('PRAGMA table_info(transaksi_kasir)').all()),
		indexes: (
			target
				.prepare(
					"SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='transaksi_kasir' AND sql IS NOT NULL"
				)
				.all() as Array<{ name: string }>
		)
			.map((r) => r.name)
			.sort(),
		foreignKeys: plain(target.prepare('PRAGMA foreign_key_list(transaksi_kasir)').all())
	});
	const seedKas = (target: DatabaseSync) => {
		for (const [id, cabang] of [
			['bk-a', 'samarinda'],
			['bk-b', 'balikpapan'],
			['bk-c', 'berau']
		])
			target.exec(
				`INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal,created_at,updated_at) VALUES('${id}','${cabang}','2026-10-01T00:00:00Z','catat','in','pendapatan_usaha',15000,'2026-10-01T00:00:00Z','2026-10-01T00:00:00Z')`
			);
	};
	const seedDetails = (target: DatabaseSync) => {
		target.exec(`INSERT INTO transaksi_kasir(id,cabang_id,buku_kas_id,produk_id,nama_produk,jumlah,nominal,harga,harga_dasar,total_tambahan,snapshot_tambahan,gula,es,catatan,snapshot_hpp,nominal_hpp,transaction_id,created_at,updated_at)
		VALUES ('tk-full','samarinda','bk-a','p1','Jus Mangga',2,15000,7500,7000,500,'[{"id":"e1","nama":"Boba"}]','less','no','tanpa gula ''asli''','{"bahan":[]}',3333.3333,'trx-1','2026-10-01T00:00:01Z','2026-10-01T00:00:02Z')`);
		target.exec(
			"INSERT INTO transaksi_kasir(id,cabang_id,buku_kas_id,jumlah,nominal,created_at,updated_at) VALUES ('tk-minimal','samarinda','bk-a',1,500,NULL,NULL)"
		);
		target.exec(
			"INSERT INTO transaksi_kasir(id,cabang_id,buku_kas_id,nama_kustom,jumlah,nominal) VALUES ('tk-kustom','balikpapan','bk-b','Item bebas',3,45000)"
		);
	};

	{
		const upgrade = playBefore(FK_MIGRATION);
		seedKas(upgrade);
		seedDetails(upgrade);
		const before = snapshotKasir(upgrade);
		assert.equal(before.rows.length, 3);
		assert.deepEqual(before.foreignKeys, [], 'sebelum 0045 tidak ada FK');

		for (const stmt of statementsOf(migrationsDir, FK_MIGRATION)) upgrade.exec(stmt);
		const after = snapshotKasir(upgrade);

		assert.deepEqual(after.rows, before.rows, '0045 tidak mengubah/menghapus satu pun baris');
		assert.deepEqual(
			after.columns,
			before.columns,
			'urutan, tipe, default, dan NOT NULL kolom sama'
		);
		assert.deepEqual(after.indexes, before.indexes, 'semua indeks dibuat ulang');
		assert.deepEqual(
			after.foreignKeys.map((r: Record<string, unknown>) => [r.table, r.from, r.to, r.on_delete]),
			[
				['buku_kas', 'cabang_id', 'cabang_id', 'NO ACTION'],
				['buku_kas', 'buku_kas_id', 'id', 'NO ACTION']
			],
			'FK komposit tanpa cascade'
		);
		assert.deepEqual(upgrade.prepare('PRAGMA foreign_key_check').all(), []);
		const leftovers = upgrade
			.prepare(
				"SELECT name FROM sqlite_master WHERE name IN ('transaksi_kasir__new', '_fk_copy_guard')"
			)
			.all();
		assert.deepEqual(leftovers, [], 'tabel sementara tidak tersisa');

		// Penegakan: yatim dan lintas cabang ditolak; induk dengan anak tidak bisa dihapus diam-diam.
		assert.throws(
			() =>
				upgrade.exec(
					"INSERT INTO transaksi_kasir(id,cabang_id,buku_kas_id,jumlah,nominal) VALUES ('x','samarinda','hilang',1,1)"
				),
			/FOREIGN KEY constraint failed/
		);
		assert.throws(
			() =>
				upgrade.exec(
					"INSERT INTO transaksi_kasir(id,cabang_id,buku_kas_id,jumlah,nominal) VALUES ('x','balikpapan','bk-a',1,1)"
				),
			/FOREIGN KEY constraint failed/,
			'cabang berbeda dengan header ditolak'
		);
		assert.throws(
			() => upgrade.exec("DELETE FROM buku_kas WHERE cabang_id='samarinda' AND id='bk-a'"),
			/FOREIGN KEY constraint failed/
		);
		// Urutan arsip/void: anak dulu, baru induk.
		upgrade.exec("DELETE FROM transaksi_kasir WHERE cabang_id='samarinda' AND buku_kas_id='bk-a'");
		upgrade.exec("DELETE FROM buku_kas WHERE cabang_id='samarinda' AND id='bk-a'");
		upgrade.close();
	}

	{
		// Data yatim: migrasi berhenti tanpa membuang apa pun, lalu aman diulang setelah dikoreksi.
		const blocked = playBefore(FK_MIGRATION);
		seedKas(blocked);
		seedDetails(blocked);
		blocked.exec(
			"INSERT INTO transaksi_kasir(id,cabang_id,buku_kas_id,jumlah,nominal) VALUES ('tk-yatim','samarinda','hilang',1,9000)"
		);
		const before = snapshotKasir(blocked);
		assert.equal(before.rows.length, 4);

		assert.throws(() => {
			for (const stmt of statementsOf(migrationsDir, FK_MIGRATION)) blocked.exec(stmt);
		}, /FOREIGN KEY constraint failed/);
		const afterFailure = snapshotKasir(blocked);
		assert.deepEqual(
			afterFailure.rows,
			before.rows,
			'baris yatim ikut utuh, tidak ada yang dibuang'
		);
		assert.deepEqual(afterFailure.foreignKeys, [], 'tabel lama tetap yang asli');
		assert.deepEqual(afterFailure.columns, before.columns);

		// Koreksi manual yang bersifat menambah (header yang hilang dipulihkan), lalu ulangi.
		blocked.exec(
			"INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal,created_at,updated_at) VALUES('hilang','samarinda','2026-10-01T00:00:00Z','catat','in','pendapatan_usaha',9000,'2026-10-01T00:00:00Z','2026-10-01T00:00:00Z')"
		);
		for (const stmt of statementsOf(migrationsDir, FK_MIGRATION)) blocked.exec(stmt);
		const retried = snapshotKasir(blocked);
		assert.deepEqual(retried.rows, before.rows, 'percobaan ulang menghasilkan data yang sama');
		assert.equal(retried.foreignKeys.length, 2);
		assert.deepEqual(blocked.prepare('PRAGMA foreign_key_check').all(), []);
		blocked.close();
	}

	{
		// Rollback 0045: FK terlepas, data dan bentuk tabel kembali persis seperti sebelum 0045.
		const rollbackSql = readFileSync(
			resolve('scripts/rollback-0045-transaksi-kasir-fk.sql'),
			'utf8'
		)
			.split('--> statement-breakpoint')
			.map((s) => s.trim())
			.filter(Boolean);
		const target = playBefore(FK_MIGRATION);
		seedKas(target);
		seedDetails(target);
		const original = snapshotKasir(target);
		for (const stmt of statementsOf(migrationsDir, FK_MIGRATION)) target.exec(stmt);
		assert.equal(snapshotKasir(target).foreignKeys.length, 2);

		for (const stmt of rollbackSql) target.exec(stmt);
		assert.deepEqual(snapshotKasir(target), original, 'rollback memulihkan data dan bentuk tabel');
		// Aman diulang, dan migrasi maju tetap bisa diterapkan lagi sesudahnya.
		for (const stmt of rollbackSql) target.exec(stmt);
		for (const stmt of statementsOf(migrationsDir, FK_MIGRATION)) target.exec(stmt);
		assert.equal(snapshotKasir(target).foreignKeys.length, 2);
		assert.deepEqual(snapshotKasir(target).rows, original.rows);
		target.close();
	}
}

export function verifyFkMigration0046(migrationsDir: string, files: string[]): void {
	const before = playMigrationsBefore(migrationsDir, files, '0046_bahan_mutasi_fk_bahan.sql');
	before.exec(
		"INSERT INTO bahan(id,cabang_id,nama,satuan) VALUES ('fk-bahan','samarinda','Fixture','gram'); INSERT INTO bahan_mutasi(id,cabang_id,bahan_id,delta_jumlah,stok_setelah,sumber,catatan,operation_key,request_fingerprint) VALUES ('fk-history','samarinda','fk-bahan',2,2,'manual','preserve','key','fingerprint')"
	);
	const rows = plain(before.prepare('SELECT * FROM bahan_mutasi ORDER BY id').all());
	const triggers = plain(
		before
			.prepare(
				"SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='bahan_mutasi' ORDER BY name"
			)
			.all()
	);
	for (const statement of statementsOf(migrationsDir, '0046_bahan_mutasi_fk_bahan.sql'))
		before.exec(statement);
	assert.deepEqual(plain(before.prepare('SELECT * FROM bahan_mutasi ORDER BY id').all()), rows);
	assert.deepEqual(
		plain(
			before
				.prepare(
					"SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='bahan_mutasi' ORDER BY name"
				)
				.all()
		),
		triggers.map((row: { name: string }) => ({ name: row.name }))
	);
	assert.throws(
		() =>
			before.exec(
				"INSERT INTO bahan_mutasi(id,cabang_id,bahan_id,delta_jumlah) VALUES ('fk-other','balikpapan','fk-bahan',1)"
			),
		/FOREIGN KEY constraint failed/
	);
	const rollback = readFileSync(resolve('scripts/rollback-0046-bahan-mutasi-fk.sql'), 'utf8')
		.split('--> statement-breakpoint')
		.map((s) => s.trim())
		.filter(Boolean);
	for (const statement of rollback) before.exec(statement);
	assert.deepEqual(plain(before.prepare('SELECT * FROM bahan_mutasi ORDER BY id').all()), rows);
	assert.equal(before.prepare('PRAGMA foreign_key_list(bahan_mutasi)').all().length, 0);
	assert.equal(
		before
			.prepare(
				"SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND tbl_name='bahan_mutasi'"
			)
			.get()?.n,
		triggers.length
	);
	before.close();

	const orphan = playMigrationsBefore(migrationsDir, files, '0046_bahan_mutasi_fk_bahan.sql');
	orphan.exec(
		"INSERT INTO bahan_mutasi(id,cabang_id,bahan_id,delta_jumlah) VALUES ('legacy-orphan','samarinda','missing',1)"
	);
	const original = plain(orphan.prepare('SELECT * FROM bahan_mutasi').all());
	orphan.exec('BEGIN');
	assert.throws(() => {
		for (const statement of statementsOf(migrationsDir, '0046_bahan_mutasi_fk_bahan.sql'))
			orphan.exec(statement);
	}, /CHECK constraint failed/);
	orphan.exec('ROLLBACK');
	assert.deepEqual(plain(orphan.prepare('SELECT * FROM bahan_mutasi').all()), original);
	assert.equal(orphan.prepare('PRAGMA foreign_key_list(bahan_mutasi)').all().length, 0);
	orphan.close();
}

// 4. Schema-vs-migration parity: setiap tabel dan kolom hasil replay migrasi harus ada di barrel schema.ts.
export function verifyDrizzleSchemaParity(db: DatabaseSync): void {
	const sqlSchemaTables = new Map<string, string[]>();
	for (const tableRow of db
		.prepare(
			"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
		)
		.all() as Array<{ name: string }>) {
		const cols = (
			db.prepare(`PRAGMA table_info(${tableRow.name})`).all() as Array<{ name: string }>
		)
			.map((c) => c.name)
			.sort();
		sqlSchemaTables.set(tableRow.name, cols);
	}

	const tsSchemaTables = new Map<string, string[]>();
	for (const exported of Object.values(drizzleSchema)) {
		if (exported && typeof exported === 'object' && Symbol.for('drizzle:Name') in exported) {
			const tableObj = exported as Parameters<typeof getTableName>[0];
			tsSchemaTables.set(getTableName(tableObj), Object.keys(getTableColumns(tableObj)).sort());
		}
	}

	assert.deepEqual(
		[...tsSchemaTables.keys()].sort(),
		[...sqlSchemaTables.keys()].sort(),
		'Tabel di barrel schema.ts harus cocok 1:1 dengan seluruh migrasi SQL'
	);
	for (const [tableName, sqlCols] of sqlSchemaTables.entries()) {
		assert.deepEqual(
			tsSchemaTables.get(tableName),
			sqlCols,
			`Kolom tabel ${tableName} di schema.ts harus cocok dengan hasil migrasi SQL`
		);
	}
	assert.ok(tsSchemaTables.has('kiosk_shift_cutover'));
	assert.ok(tsSchemaTables.has('kiosk_inventory_projection_permit'));
	assert.ok(tsSchemaTables.get('sesi_toko')?.includes('kiosk_managed'));
}
