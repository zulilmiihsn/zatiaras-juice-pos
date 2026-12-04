import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
	buildArchiveSnapshot,
	summarizeManualRows,
	ArchiveUseCaseError
} from '$lib/server/archive/archiveSnapshot';
import { previewArchive, validateArchiveYear } from '$lib/server/archive/archiveUseCase';
import { branchContext } from '$lib/server/branchResolver';
import { createTestD1 } from './helpers/testD1';

// validateArchiveYear: batas kontrak route lama.
assert.throws(
	() => validateArchiveYear(Number.NaN),
	(e: unknown) => {
		assert.ok(e instanceof ArchiveUseCaseError);
		assert.equal(e.status, 400);
		return true;
	}
);
assert.throws(() => validateArchiveYear(2019), /Tahun tidak valid/);
assert.throws(() => validateArchiveYear(2101), /Tahun tidak valid/);
validateArchiveYear(2020);
validateArchiveYear(2026);

// buildArchiveSnapshot: perakitan deterministik.
const snapshot = buildArchiveSnapshot({
	branch: 'samarinda',
	year: 2026,
	cutoffWita: new Date('2026-01-01T00:00:00+08:00'),
	archiveJobId: 'job-12345678',
	bukuKas: [
		{ id: 'bk1', transaction_id: 'tx1', revision: 2, nominal: 1000 },
		{ id: 'bk2', transaction_id: null, revision: null, nominal: 2000 }
	],
	transaksiKasir: [{ id: 'tk1' }, { id: 'tk2' }, { id: 'tk3' }],
	now: new Date('2026-09-16T00:00:00.000Z')
});
assert.equal(snapshot.total, 5);
assert.equal(snapshot.filename, 'arsip-samarinda-sebelum-2026-job-1234.json');
assert.equal(snapshot.key, 'arsip/samarinda/2026/arsip-samarinda-sebelum-2026-job-1234.json');
assert.deepEqual(snapshot.itemManifest, [
	{ id: 'bk1', transaction_id: 'tx1', revision: 2 },
	{ id: 'bk2', transaction_id: null, revision: 0 }
]);
assert.deepEqual(snapshot.tkIds, ['tk1', 'tk2', 'tk3']);
assert.equal(snapshot.checksum, createHash('sha256').update(snapshot.content).digest('hex'));
const parsed = JSON.parse(snapshot.content) as {
	meta: {
		counts: { buku_kas: number; transaksi_kasir: number };
		branch: string;
		before_year: number;
	};
};
assert.deepEqual(parsed.meta.counts, { buku_kas: 2, transaksi_kasir: 3 });
assert.equal(parsed.meta.branch, 'samarinda');
assert.equal(parsed.meta.before_year, 2026);

// summarizeManualRows: pos dilewati, grup per hari WITA + dimensi.
const summaries = summarizeManualRows([
	{
		id: 'a',
		sumber: 'pos',
		waktu: '2025-12-01T00:00:00.000Z',
		tipe: 'in',
		jenis: 'pendapatan_usaha',
		nominal: 99999
	},
	{
		id: 'b',
		sumber: 'catat',
		waktu: '2025-12-01T10:00:00.000Z',
		tipe: 'in',
		jenis: 'pendapatan_usaha',
		nominal: 1000
	},
	{
		id: 'c',
		sumber: 'catat',
		waktu: '2025-12-01T11:00:00.000Z',
		tipe: 'in',
		jenis: 'pendapatan_usaha',
		nominal: 2000
	},
	{
		id: 'd',
		sumber: 'catat',
		waktu: '2025-12-01T10:00:00.000Z',
		tipe: 'out',
		jenis: 'beban_usaha',
		nominal: 500
	},
	{
		id: 'e',
		sumber: 'catat',
		waktu: '2025-12-02T10:00:00.000Z',
		tipe: 'in',
		jenis: 'pendapatan_usaha',
		nominal: 700
	}
]);
assert.equal(summaries.size, 3);
assert.deepEqual(summaries.get('2025-12-01:in:pendapatan_usaha:none'), {
	tanggal_wita: '2025-12-01',
	tipe: 'in',
	jenis: 'pendapatan_usaha',
	metode_bayar: null,
	count: 2,
	total_nominal: 3000
});

// Tepi WITA: 16:00 UTC = 00:00 WITA hari berikutnya.
const edge = summarizeManualRows([
	{
		id: 'w',
		sumber: 'catat',
		waktu: '2025-12-31T16:00:00.000Z',
		tipe: 'in',
		jenis: 'x',
		nominal: 1
	}
]);
assert.deepEqual([...edge.keys()], ['2026-01-01:in:x:none']);

// Waktu rusak: fallback slice mentah, tidak melempar.
const broken = summarizeManualRows([
	{ id: 'z', sumber: 'catat', waktu: 'bukan-tanggal', tipe: 'in', jenis: 'x', nominal: 1 }
]);
assert.deepEqual([...broken.keys()], ['bukan-tang:in:x:none']);

const { db, close } = await createTestD1();
try {
	const rows = [
		['old-pos', 'samarinda', '2025-12-31T15:59:59.999Z', 'pos', 'in', 100, 'pending'],
		['old-in', 'samarinda', '2025-12-01T00:00:00.000Z', 'catat', 'in', 10, null],
		['old-out', 'samarinda', '2025-12-02T00:00:00.000Z', 'catat', 'out', 25, null],
		['at-cutoff', 'samarinda', '2025-12-31T16:00:00.000Z', 'pos', 'in', 1000, 'pending'],
		['foreign', 'berau', '2025-12-01T00:00:00.000Z', 'pos', 'in', 9000, 'pending']
	] as const;
	await db.batch(
		rows.map((row) =>
			db
				.prepare(
					`INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,nominal,preparation_state,jenis,stock_policy_mode,stock_policy_revision)
		 VALUES(?,?,?,?,?,?,?,'pendapatan_usaha','tracked',0)`
				)
				.bind(...row)
		)
	);
	// Data rusak warisan (yatim, lintas cabang) tidak bisa lagi dibuat saat FK menyala; shard yang
	// belum dimigrasi masih bisa memilikinya, jadi arsip tetap diuji terhadap keadaan itu.
	await db.prepare('PRAGMA foreign_keys = OFF').run();
	await db.batch(
		[
			['old-detail', 'samarinda', 'old-pos'],
			['cutoff-detail', 'samarinda', 'at-cutoff'],
			['foreign-detail', 'berau', 'foreign'],
			['foreign-link', 'berau', 'old-pos'],
			['orphan-detail', 'samarinda', 'missing']
		].map((row) =>
			db
				.prepare(
					'INSERT INTO transaksi_kasir(id,cabang_id,buku_kas_id,jumlah,nominal) VALUES(?,?,?,1,100)'
				)
				.bind(...row)
		)
	);
	await db.prepare('PRAGMA foreign_keys = ON').run();
	const inventory = async () =>
		Promise.all(
			['buku_kas', 'transaksi_kasir', 'archive_jobs'].map(async (table) => {
				const { results } = await db
					.prepare(`SELECT * FROM ${table} ORDER BY id`)
					.all<Record<string, unknown>>();
				// Seluruh kolom tetap dibandingkan; telemetry query bukan state bisnis.
				return results.map((row) => ({ ...row }));
			})
		);
	const before = await inventory();
	// Simulate a shard that cannot answer the pending-orders query (other totals still work).
	await db
		.prepare('ALTER TABLE buku_kas RENAME COLUMN preparation_state TO unavailable_state')
		.run();
	await assert.rejects(previewArchive(db, branchContext('samarinda'), 2026), /Antrean/);
	await db
		.prepare('ALTER TABLE buku_kas RENAME COLUMN unavailable_state TO preparation_state')
		.run();
	const { previewArchiveRange } = await import('../lib/server/archive/archiveUseCase');
	const range = await previewArchiveRange(
		db,
		branchContext('samarinda'),
		'2025-12-01',
		'2025-12-01'
	);
	assert.deepEqual(range.counts, { buku_kas: 1, pos: 0, manual: 1, transaksi_kasir: 0 });
	assert.equal(range.financials.total_in, 10);
	assert.equal(range.pending_orders, 0);
	const boundary = await previewArchiveRange(
		db,
		branchContext('samarinda'),
		'2026-01-01',
		'2026-01-01'
	);
	assert.equal(boundary.counts.buku_kas, 1);
	assert.equal(boundary.pending_orders, 1);
	await assert.rejects(
		previewArchiveRange(db, branchContext('samarinda'), '2026-02-30', '2026-03-01')
	);
	await assert.rejects(
		previewArchiveRange(db, branchContext('samarinda'), '2026-01-02', '2026-01-01')
	);
	assert.deepEqual(await previewArchive(db, branchContext('samarinda'), 2026), {
		branch: 'samarinda',
		before_year: 2026,
		cutoff_wita: '2025-12-31T16:00:00.000Z',
		counts: { buku_kas: 3, pos: 1, manual: 2, transaksi_kasir: 1 },
		financials: { total_in: 110, total_out: 25 },
		pending_orders: 1
	});
	assert.deepEqual(await previewArchive(db, branchContext('balikpapan'), 2026), {
		branch: 'balikpapan',
		before_year: 2026,
		cutoff_wita: '2025-12-31T16:00:00.000Z',
		counts: { buku_kas: 0, pos: 0, manual: 0, transaksi_kasir: 0 },
		financials: { total_in: 0, total_out: 0 },
		pending_orders: 0
	});
	await assert.rejects(previewArchive(db, branchContext('samarinda'), 2026.5), /Tahun tidak valid/);
	assert.deepEqual(
		await inventory(),
		before,
		'Preview never mutates ledger, details or archive jobs'
	);
} finally {
	await close();
}

console.log('archive-usecase-tests: snapshot/preview/cutoff/tenant/read-only assertions passed');
process.exit(0);
