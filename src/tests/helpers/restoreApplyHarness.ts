import type { D1Database } from '@cloudflare/workers-types';
import { buildRestoreChunks } from '../../../scripts/restore-archive-lib.mjs';
import { applyRestorePlan } from './restorePlan';

export type RestoreArchive = Parameters<typeof buildRestoreChunks>[0];

export const RESTORE_HEADER = {
	id: 'bk',
	cabang_id: 'samarinda',
	waktu: '2025-12-01T01:00:00Z',
	sumber: 'catat',
	tipe: 'in',
	jenis: 'pendapatan_usaha',
	nominal: 40000,
	metode_bayar: 'tunai'
};

export const BASE_RESTORE_ARCHIVE = {
	meta: {
		schema_version: 2,
		archive_id: 'arc',
		branch: 'samarinda',
		counts: { buku_kas: 1, transaksi_kasir: 0 }
	},
	buku_kas: [RESTORE_HEADER],
	transaksi_kasir: []
};

export const NUMBERED_RECEIPT_SNAPSHOT = JSON.stringify({
	schema_version: 1,
	items: [
		{
			product_id: 'juice-fixture',
			nama: 'Jus fixture',
			jumlah: 2,
			harga: 20_000,
			nominal: 40_000,
			harga_dasar: 20_000,
			total_tambahan: 0,
			tambahan: [],
			gula: null,
			es: null,
			catatan: null
		}
	],
	total_amount: 40_000,
	total_qty: 2,
	cash_received: 50_000,
	change: 10_000,
	metode_bayar: 'tunai',
	committed_at: '2025-12-01T01:00:00.000Z',
	customer_name: 'Fixture customer',
	settings: { nama_toko: 'Fixture at sale', alamat: 'Old address', ucapan: 'Thank you' }
});

export const NUMBERED_HEADER = {
	...RESTORE_HEADER,
	sumber: 'pos',
	jumlah: 2,
	transaction_id: 'sale-restore',
	idempotency_key: 'restore-sale-key',
	receipt_snapshot: NUMBERED_RECEIPT_SNAPSHOT,
	preparation_state: 'done',
	preparation_revision: 3,
	preparation_completed_at: '2025-12-01T01:05:00.000Z',
	preparation_completed_by: 'kasir-fixture',
	nomor_harian: 7,
	tanggal_nomor: '2025-12-01',
	created_at: '2025-12-01T01:00:00Z'
};

export const NUMBERED_ARCHIVE: RestoreArchive = {
	...BASE_RESTORE_ARCHIVE,
	meta: { ...BASE_RESTORE_ARCHIVE.meta, counts: { buku_kas: 1, transaksi_kasir: 1 } },
	buku_kas: [NUMBERED_HEADER],
	transaksi_kasir: [
		{
			id: 'tk-numbered',
			cabang_id: 'samarinda',
			buku_kas_id: 'bk',
			produk_id: 'juice-fixture',
			nama_produk: 'Jus fixture',
			jumlah: 2,
			nominal: 40000,
			harga: 20000,
			harga_dasar: 20000,
			total_tambahan: 0,
			snapshot_tambahan: '[]',
			nominal_hpp: 12000,
			snapshot_hpp: '{"total":12000}',
			transaction_id: 'sale-restore',
			created_at: '2025-12-01T01:00:00Z'
		}
	]
};

export function createRestoreApplyHarness(db: D1Database) {
	async function execute(input: RestoreArchive = BASE_RESTORE_ARCHIVE) {
		return applyRestorePlan(db, buildRestoreChunks(input));
	}

	async function reset() {
		await db.batch(
			[
				'DROP TRIGGER IF EXISTS fail_restore',
				'DROP TRIGGER IF EXISTS fail_restore_marker',
				...[
					'archive_restore_rows',
					'archive_restore_jobs',
					'transaksi_kasir',
					'buku_kas',
					'pengaturan',
					'archive_jobs',
					'pos_nomor_harian',
					'ringkasan_kas_arsip_harian',
					'ringkasan_penjualan_harian',
					'penjualan_produk_harian'
				].map((t) => `DELETE FROM ${t}`)
			].map((q) => db.prepare(q))
		);
		await db
			.prepare(
				"INSERT INTO ringkasan_kas_arsip_harian(id,cabang_id,archive_id,tanggal_wita,tipe,jenis,jumlah_transaksi,total_nominal,created_at) VALUES('sum','samarinda','arc','2025-12-01','in','pendapatan_usaha',1,40000,'2026-09-16')"
			)
			.run();
	}

	async function seedNumberedRestore() {
		await reset();
		await db.batch(
			[
				"UPDATE ringkasan_kas_arsip_harian SET archive_id='other-arc' WHERE id='sum'",
				"INSERT INTO ringkasan_penjualan_harian(id,cabang_id,tanggal_penjualan,jumlah_transaksi,jumlah_item,penjualan_kotor,penjualan_tunai,total_hpp) VALUES('day','samarinda','2025-12-01',1,2,40000,40000,12000)",
				"INSERT INTO penjualan_produk_harian(id,cabang_id,tanggal_penjualan,produk_id,nama_produk,jumlah,penjualan_kotor,penjualan_tunai,jumlah_transaksi) VALUES('product-day','samarinda','2025-12-01','juice-fixture','Jus fixture',2,40000,40000,1)",
				"INSERT INTO archive_jobs(id,cabang_id,before_year,cutoff,status,owner_token,lease_expires_at,created_at,updated_at) VALUES('arc','samarinda',2026,'2026-01-01','completed','restore-fixture',0,'2026-10-02T00:00:00Z','2026-10-02T00:00:00Z')"
			].map((q) => db.prepare(q))
		);
	}

	/** Job arsip selesai + ringkasan manualnya untuk archive_id terpisah dari 'arc'. */
	async function seedSeparateArchive(archiveId: string) {
		await db
			.prepare(
				"INSERT INTO archive_jobs(id,cabang_id,before_year,cutoff,status,owner_token,lease_expires_at,created_at,updated_at) SELECT ?,cabang_id,before_year,cutoff,'completed',owner_token,lease_expires_at,created_at,updated_at FROM archive_jobs WHERE id='arc'"
			)
			.bind(archiveId)
			.run();
		await db
			.prepare(
				"INSERT INTO ringkasan_kas_arsip_harian(id,cabang_id,archive_id,tanggal_wita,tipe,jenis,jumlah_transaksi,total_nominal,created_at) VALUES(?,'samarinda',?,'2025-12-01','in','pendapatan_usaha',1,40000,'2026-10-02')"
			)
			.bind(`${archiveId}-summary`, archiveId)
			.run();
	}

	async function snapshotRestoreState() {
		const tables = [
			'buku_kas',
			'transaksi_kasir',
			'pos_nomor_harian',
			'ringkasan_kas_arsip_harian',
			'ringkasan_penjualan_harian',
			'penjualan_produk_harian',
			'pengaturan',
			'archive_jobs'
		];
		return Object.fromEntries(
			await Promise.all(
				tables.map(async (table) => {
					const { results } = await db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
					return [table, results.map((row) => ({ ...row }))];
				})
			)
		);
	}

	return { execute, reset, seedNumberedRestore, seedSeparateArchive, snapshotRestoreState };
}

export type RestoreApplyHarness = ReturnType<typeof createRestoreApplyHarness>;
