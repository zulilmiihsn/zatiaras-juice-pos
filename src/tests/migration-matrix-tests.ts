import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import {
	verifyDrizzleSchemaParity,
	verifyFkMigration0045,
	verifyFkMigration0046
} from './helpers/migrationMatrixChecks';
import { verifyMigrationLedgerAndStockGuards } from './helpers/migrationMatrixGuardChecks';

/**
 * Migration Matrix & Schema Verification Tests (DB-002 / QA-002)
 */

const MIGRATIONS_DIR = resolve('drizzle');
const JOURNAL_FILE = resolve('drizzle/meta/_journal.json');
const MANIFEST_FILE = resolve('drizzle/meta/manifest.json');

assert.equal(existsSync(JOURNAL_FILE), true, 'Journal file must exist');
assert.equal(existsSync(MANIFEST_FILE), true, 'Manifest file must exist');

const journal = JSON.parse(readFileSync(JOURNAL_FILE, 'utf8'));
const manifest = JSON.parse(readFileSync(MANIFEST_FILE, 'utf8'));

const journalEntries = journal.entries || [];
assert.equal(journalEntries.length >= 24, true, 'Journal must contain at least 24 entries');

const files = readdirSync(MIGRATIONS_DIR)
	.filter((f) => f.endsWith('.sql'))
	.sort();
assert.equal(files.length, journalEntries.length, 'File count must match journal entries count');

assert.deepEqual(
	Object.keys(manifest).sort(),
	files,
	'Manifest must list exactly the migration files'
);

// Check each migration file against journal and manifest
for (let i = 0; i < journalEntries.length; i++) {
	const entry = journalEntries[i];
	assert.equal(entry.idx, i, 'Journal indices must be consecutive');
	assert.equal(
		entry.tag.split('_')[0],
		String(i).padStart(4, '0'),
		'Migration number must match index'
	);
	const expectedFile = `${entry.tag}.sql`;
	assert.equal(files[i], expectedFile, `Migration file index ${i} tag must match`);

	const filePath = join(MIGRATIONS_DIR, expectedFile);
	const sqlText = readFileSync(filePath, 'utf8');
	const normalizedSql = sqlText.replace(/\r\n/g, '\n');
	const sha = createHash('sha256').update(normalizedSql).digest('hex');

	assert.equal(
		sha,
		manifest[expectedFile],
		`SHA-256 for ${expectedFile} must match recorded manifest hash`
	);

	// Verify basic SQL sanity
	assert.equal(sqlText.length > 0, true, `${expectedFile} must not be empty`);
}

import { DatabaseSync } from 'node:sqlite';

// Verify latest migrations define required idempotency, receipt, archive, and key-value columns
const migration0023 = readFileSync(
	join(MIGRATIONS_DIR, '0023_idempotency_receipt_and_archive_summary.sql'),
	'utf8'
);
assert.match(migration0023, /request_fingerprint/);
assert.match(migration0023, /receipt_snapshot/);
assert.match(migration0023, /ringkasan_kas_arsip_harian/);

const migration0024 = readFileSync(
	join(MIGRATIONS_DIR, '0024_pengaturan_kunci_nilai_key_value.sql'),
	'utf8'
);
assert.match(migration0024, /kunci/);
assert.match(migration0024, /nilai/);

// Real SQLite In-Memory Database Playback & PRAGMA quick_check (DB-002)
const db = new DatabaseSync(':memory:');

for (const file of files) {
	if (file === '0041_purchase_request_fingerprint.sql') {
		// Upgrade nyata dari schema 0040: histori/unique key tidak dibackfill atau ditulis ulang.
		db.exec(`INSERT INTO bahan(id, cabang_id, nama, satuan, stok_saat_ini) VALUES
			('upgrade-purchase-bahan', 'berau', 'Fixture', 'gram', 77);
			INSERT INTO bahan_mutasi(id, cabang_id, bahan_id, delta_jumlah, stok_setelah, sumber, operation_key)
			VALUES ('upgrade-purchase-ledger', 'berau', 'upgrade-purchase-bahan', 7, 77, 'manual', 'upgrade-legacy-key');`);
	}
	if (file === '0042_archive_restore_staging.sql')
		db.exec(
			"INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal,created_at,updated_at) VALUES('upgrade-staging-history','berau','2025-01-01T00:00:00Z','catat','in','pendapatan_usaha',9450,'2025-01-01T00:00:00Z','2025-01-01T00:00:00Z')"
		);
	const beforeStaging =
		file === '0042_archive_restore_staging.sql'
			? JSON.stringify(db.prepare('SELECT * FROM buku_kas ORDER BY id').all())
			: null;
	const metricsUpgrade = file === '0052_drop_request_metrics_branch_path_index.sql';
	if (metricsUpgrade)
		db.exec(`INSERT INTO request_metrics (id, cabang_id, method, path, status, duration_ms, created_at)
			VALUES ('metrics-a','samarinda','GET','/api/produk',200,2,'2026-11-01T00:00:00.000Z'),
			       ('metrics-b','berau','POST','/api/pos',503,51,'2026-11-01T00:00:01.000Z');`);
	const beforeMetrics = metricsUpgrade
		? db.prepare('SELECT * FROM request_metrics ORDER BY id').all()
		: null;
	const summaryUpgrade = file === '0053_drop_duplicate_daily_sales_index.sql';
	if (summaryUpgrade)
		db.exec(`INSERT INTO ringkasan_penjualan_harian (id,cabang_id,tanggal_penjualan,penjualan_kotor)
			VALUES ('summary-a','samarinda','2026-11-01',3000),('summary-b','berau','2026-11-01',7000);`);
	const reportRange = `SELECT id, penjualan_kotor FROM ringkasan_penjualan_harian
		WHERE cabang_id='samarinda' AND tanggal_penjualan BETWEEN '2026-11-01' AND '2026-11-30' ORDER BY tanggal_penjualan`;
	const beforeSummary = summaryUpgrade ? db.prepare(reportRange).all() : null;
	const content = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
	const statements = content
		.split('--> statement-breakpoint')
		.map((s) => s.trim())
		.filter(Boolean);

	for (const stmt of statements) {
		db.exec(stmt);
	}
	if (beforeStaging !== null) {
		assert.equal(
			JSON.stringify(db.prepare('SELECT * FROM buku_kas ORDER BY id').all()),
			beforeStaging,
			'0042 is additive, no ledger rewrite'
		);
		assert.equal(db.prepare('SELECT COUNT(*) AS n FROM archive_restore_jobs').get()?.n, 0);
		assert.equal(db.prepare('SELECT COUNT(*) AS n FROM archive_restore_rows').get()?.n, 0);
		db.exec("DELETE FROM buku_kas WHERE id='upgrade-staging-history'");
	}
	if (beforeMetrics) {
		assert.deepEqual(db.prepare('SELECT * FROM request_metrics ORDER BY id').all(), beforeMetrics);
		const indexes = db
			.prepare('PRAGMA index_list(request_metrics)')
			.all()
			.map((row) => row.name);
		assert.ok(indexes.includes('idx_request_metrics_branch_created'));
		assert.ok(!indexes.includes('idx_request_metrics_branch_path'));
		db.exec("DELETE FROM request_metrics WHERE id IN ('metrics-a','metrics-b')");
	}
	if (beforeSummary) {
		assert.deepEqual(db.prepare(reportRange).all(), beforeSummary);
		const indexes = db.prepare('PRAGMA index_list(ringkasan_penjualan_harian)').all();
		assert.ok(
			indexes.some((row) => row.name === 'idx_daily_sales_branch_date' && row.unique === 1)
		);
		assert.ok(!indexes.some((row) => row.name === 'idx_daily_sales_branch_date_range'));
		db.exec(`INSERT INTO ringkasan_penjualan_harian (id,cabang_id,tanggal_penjualan,penjualan_kotor)
			VALUES ('summary-retry','samarinda','2026-11-01',2000)
			ON CONFLICT(cabang_id,tanggal_penjualan) DO UPDATE SET penjualan_kotor=penjualan_kotor+excluded.penjualan_kotor;`);
		assert.deepEqual(
			db
				.prepare(reportRange)
				.all()
				.map((row) => ({ ...row })),
			[{ id: 'summary-a', penjualan_kotor: 5000 }]
		);
		assert.equal(
			db
				.prepare("SELECT penjualan_kotor FROM ringkasan_penjualan_harian WHERE id='summary-b'")
				.get()?.penjualan_kotor,
			7000
		);
		db.exec("DELETE FROM ringkasan_penjualan_harian WHERE id IN ('summary-a','summary-b')");
	}
}

assert.deepEqual(
	db
		.prepare('PRAGMA table_info(archive_restore_rows)')
		.all()
		.map(({ name }) => name),
	['job_id', 'kind', 'row_id', 'data_json'],
	'Ownership of restore staging rows is derived from the job'
);

const legacyPurchase = db
	.prepare(
		`SELECT request_fingerprint, delta_jumlah, stok_setelah, operation_key
	FROM bahan_mutasi WHERE cabang_id = 'berau' AND id = 'upgrade-purchase-ledger'`
	)
	.get();
assert.deepEqual(
	{ ...legacyPurchase },
	{
		request_fingerprint: null,
		delta_jumlah: 7,
		stok_setelah: 77,
		operation_key: 'upgrade-legacy-key'
	}
);
assert.equal(
	db
		.prepare(
			"SELECT stok_saat_ini FROM bahan WHERE cabang_id = 'berau' AND id = 'upgrade-purchase-bahan'"
		)
		.get()?.stok_saat_ini,
	77
);
assert.throws(
	() =>
		db.exec(`INSERT INTO bahan_mutasi(id, cabang_id, bahan_id, delta_jumlah, sumber, operation_key)
	VALUES ('upgrade-key-collision', 'berau', 'upgrade-purchase-bahan', 1, 'manual', 'upgrade-legacy-key')`),
	/UNIQUE constraint failed/
);

// 0045: FK transaksi_kasir -> buku_kas lewat rebuild tabel. Kontraknya: tidak ada baris yang
// berubah atau hilang, dan data tidak konsisten menggagalkan migrasi, bukan dibuang diam-diam.
verifyFkMigration0045(MIGRATIONS_DIR, files);

// 1. Execute real PRAGMA quick_check on SQLite C-engine
const quickCheckRows = db.prepare('PRAGMA quick_check;').all() as Array<{ quick_check?: string }>;
assert.equal(quickCheckRows.length, 1, 'PRAGMA quick_check must return 1 row');
assert.equal(quickCheckRows[0].quick_check, 'ok', 'Real SQLite PRAGMA quick_check must return ok');

// 2. Verify all core tables exist in schema
const tables = (
	db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
).map((t) => t.name);
const expectedTables = [
	'produk',
	'buku_kas',
	'transaksi_kasir',
	'resep_produk',
	'bahan',
	'kategori',
	'pengaturan',
	'sesi_toko',
	'ringkasan_penjualan_harian',
	'ringkasan_kas_arsip_harian',
	'stock_policy',
	'stock_policy_transitions',
	'produk_mutasi',
	'stock_reconciliations',
	'stock_reconciliation_items',
	'offline_stock_reviews',
	'pos_nomor_harian'
];
for (const expected of expectedTables) {
	assert.equal(
		tables.includes(expected),
		true,
		`Table ${expected} must exist after all migrations`
	);
}

// 3. Verify pengaturan has kunci and nilai columns
const pengaturanCols = (
	db.prepare('PRAGMA table_info(pengaturan);').all() as Array<{ name: string }>
).map((c) => c.name);
assert.equal(pengaturanCols.includes('kunci'), true, 'pengaturan table must contain kunci column');
assert.equal(pengaturanCols.includes('nilai'), true, 'pengaturan table must contain nilai column');

const stockPolicyTriggers = (
	db
		.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='stock_policy'")
		.all() as Array<{ name: string }>
).map((row) => row.name);
assert.deepEqual(stockPolicyTriggers.sort(), [
	'kiosk_inventory_stock_policy_delete',
	'kiosk_inventory_stock_policy_insert',
	'kiosk_inventory_stock_policy_update',
	'trg_stock_policy_insert_guard',
	'trg_stock_policy_reconciliation_job_guard',
	'trg_stock_policy_transition_insert',
	'trg_stock_policy_transition_update',
	'trg_stock_policy_update_guard'
]);

const bukuKasColumns = (
	db.prepare('PRAGMA table_info(buku_kas);').all() as Array<{ name: string }>
).map((column) => column.name);
for (const column of [
	'stock_policy_mode',
	'stock_policy_revision',
	'stock_replay_disposition',
	'preparation_state',
	'preparation_revision',
	'preparation_completed_at',
	'preparation_completed_by',
	'restored_from_archive',
	'nomor_harian',
	'tanggal_nomor'
]) {
	assert.ok(bukuKasColumns.includes(column), `buku_kas must contain ${column}`);
}
// 0036: counter harian atomik + guard pasangan nomor/tanggal.
verifyMigrationLedgerAndStockGuards(db);

verifyFkMigration0046(MIGRATIONS_DIR, files);

const bahanForeignKeys = db.prepare('PRAGMA foreign_key_list(bahan_mutasi)').all();
assert.equal(
	bahanForeignKeys.length,
	2,
	'bahan_mutasi must reference bahan within the same branch'
);
assert.throws(
	() =>
		db.exec(
			"INSERT INTO bahan_mutasi(id,cabang_id,bahan_id,delta_jumlah) VALUES ('fk-orphan','samarinda','missing-bahan',1)"
		),
	/FOREIGN KEY constraint failed/
);
assert.throws(
	() => db.exec("DELETE FROM bahan WHERE id='upgrade-purchase-bahan' AND cabang_id='berau'"),
	/FOREIGN KEY constraint failed/
);
assert.equal(
	db.prepare("SELECT count(*) AS n FROM bahan_mutasi WHERE id='upgrade-purchase-ledger'").get()?.n,
	1
);

const reviewTriggers = (
	db
		.prepare(
			"SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='offline_stock_reviews'"
		)
		.all() as Array<{ name: string }>
).map((row) => row.name);
assert.ok(
	reviewTriggers.includes('trg_offline_stock_review_transition_guard'),
	'offline reviews must have transition guard'
);

assert.equal(
	tables.includes('stock_feature_rollout'),
	false,
	'gate pilot stock_feature_rollout dihapus oleh migrasi 0047'
);

db.exec(`INSERT INTO offline_stock_reviews (
	cabang_id, idempotency_key, request_fingerprint, queued_at,
	policy_revision_at_queue, current_policy_revision, revision, status
) VALUES ('samarinda', 'matrix-review', 'matrix-fp', 1, 0, 1, 0, 'pending')`);
assert.throws(
	() =>
		db.exec(`UPDATE offline_stock_reviews SET status = 'consumed', revision = revision + 1, consumed_at = '2026-09-24'
			WHERE cabang_id = 'samarinda' AND idempotency_key = 'matrix-review'`),
	/INVALID_OFFLINE_STOCK_REVIEW_TRANSITION/
);

// 4. Schema-vs-migration parity: setiap tabel dan kolom hasil replay migrasi harus ada di barrel schema.ts.
verifyDrizzleSchemaParity(db);

console.log(
	`migration-matrix-tests: Verified ${files.length}/${files.length} migrations against journal & manifest + Real SQLite PRAGMA quick_check: ok (100% integrity)`
);
