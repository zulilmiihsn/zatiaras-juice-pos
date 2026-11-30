import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isHttpError } from '@sveltejs/kit';
import {
	DELETE as PRODUK_DELETE,
	PATCH as PRODUK_PATCH,
	POST as PRODUK_POST
} from '../routes/api/produk/+server';
import {
	DELETE as KATEGORI_DELETE,
	PATCH as KATEGORI_PATCH,
	POST as KATEGORI_POST
} from '../routes/api/kategori/+server';
import { DELETE as BAHAN_DELETE, POST as BAHAN_POST } from '../routes/api/bahan/+server';
import { PUT as RESEP_PUT } from '../routes/api/resep-produk/+server';
import { PATCH as TAMBAHAN_PATCH, POST as TAMBAHAN_POST } from '../routes/api/tambahan/+server';
import { branchContext } from '../lib/server/branchResolver';
import { DomainError } from '../lib/server/domainError';
import {
	assertCatalogFields,
	insertKategoriRowsForBranch,
	insertProdukRowsForBranch,
	insertTambahanRowsForBranch,
	rejectDirectStockWrite,
	updateKategoriRowForBranch,
	updateProdukForBranch,
	updateTambahanRowForBranch
} from '../lib/server/services/catalogService';
import { computeMetrics } from '../../scripts/quality-baseline.mjs';
import { createTestD1 } from './helpers/testD1';

// Route katalog: validasi field di server, dan hapus menu/kategori tanpa baris yatim.
const { db, close } = await createTestD1();

const owner = {
	id: 'session-pemilik',
	userId: 'pemilik-1',
	username: 'pemilik',
	role: 'pemilik',
	branch: 'samarinda',
	createdAt: 0,
	expiresAt: Date.now() + 60_000,
	unlockedPages: [],
	unlockExpiresAt: 0
};

async function del(handler: (event: never) => unknown, id: string): Promise<number> {
	try {
		const response = (await handler({
			url: new URL(`http://localhost/api/x?id=${id}`),
			platform: { env: { DB_SAMARINDA_GROUP: db } },
			locals: { authSession: owner }
		} as never)) as Response;
		return response.status;
	} catch (error) {
		const httpStatus = (error as { status?: number }).status;
		if (typeof httpStatus === 'number') return httpStatus;
		throw error;
	}
}

async function write(
	handler: (event: never) => unknown,
	method: string,
	body: unknown,
	query = ''
): Promise<number> {
	try {
		const response = (await handler({
			url: new URL(`http://localhost/api/x${query}`),
			request: new Request('http://localhost/api/x', { method, body: JSON.stringify(body) }),
			platform: { env: { DB_SAMARINDA_GROUP: db } },
			locals: { authSession: owner }
		} as never)) as Response;
		return response.status;
	} catch (error) {
		const httpStatus = (error as { status?: number }).status;
		if (typeof httpStatus === 'number') return httpStatus;
		throw error;
	}
}

const count = (sql: string) => db.prepare(sql).first<number>('n');

try {
	await db.batch([
		db.prepare("INSERT INTO kategori (id, cabang_id, nama) VALUES ('kat-1', 'samarinda', 'Jus')"),
		db.prepare(
			`INSERT INTO produk (id, cabang_id, nama, harga, kategori_id, is_active)
			 VALUES ('p-1', 'samarinda', 'Jus Mangga', 10000, 'kat-1', 1)`
		),
		db.prepare(
			"INSERT INTO bahan (id, cabang_id, nama, satuan) VALUES ('b-1', 'samarinda', 'Mangga', 'gram')"
		),
		db.prepare(
			"INSERT INTO bahan (id, cabang_id, nama, satuan) VALUES ('b-yatim', 'samarinda', 'Jeruk', 'gram')"
		),
		// balikpapan berbagi shard dengan samarinda: ID-nya ada di database yang sama.
		db.prepare(
			"INSERT INTO bahan (id, cabang_id, nama, satuan) VALUES ('b-s2', 'balikpapan', 'Susu', 'ml')"
		),
		db.prepare(
			`INSERT INTO resep_produk (id, cabang_id, produk_id, bahan_id, jumlah_per_item)
			 VALUES ('r-1', 'samarinda', 'p-1', 'b-1', 100),
			        ('r-yatim', 'samarinda', 'p-sudah-dihapus', 'b-yatim', 50)`
		)
	]);

	// Harga negatif/bukan angka dan nama kosong ditolak sebelum menyentuh DB.
	assert.equal(await write(TAMBAHAN_POST, 'POST', { payload: { nama: 'Keju', harga: -500 } }), 400);
	assert.equal(await write(TAMBAHAN_POST, 'POST', { payload: { nama: '  ', harga: 500 } }), 400);
	assert.equal(await write(TAMBAHAN_POST, 'POST', { payload: { nama: 'Keju', harga: 500 } }), 200);
	assert.equal(await write(KATEGORI_POST, 'POST', { payload: { nama: ' ' } }), 400);
	assert.equal(
		await write(PRODUK_POST, 'POST', { payload: { nama: 'Teh', harga: 5000, stok: 10 } }),
		409
	);
	assert.equal(await write(PRODUK_PATCH, 'PATCH', { where: {}, payload: { harga: 5000 } }), 400);
	assert.equal(
		await write(PRODUK_PATCH, 'PATCH', { where: { id: 'p-1' }, payload: { harga: 'gratis' } }),
		400
	);
	assert.equal(
		await write(PRODUK_PATCH, 'PATCH', { where: { id: 'p-1' }, payload: { harga: 12000 } }),
		200
	);

	// DomainError langsung dari catalogService (bebas SvelteKit) + decoupling route dari DB.
	assert.throws(
		() => rejectDirectStockWrite({ stok: 1 }),
		(err: unknown) => err instanceof DomainError && err.status === 409
	);
	assert.throws(
		() => assertCatalogFields({ nama: '' }, { requireName: true }),
		(err: unknown) => err instanceof DomainError && err.status === 400
	);
	assert.equal(branchContext('samarinda'), 'samarinda');
	assert.equal(computeMetrics().routeDbImportCount, 0);

	// Array kosong dan payload update kosong/immutable ditolak dengan 400 VALIDATION_ERROR (bukan 500 Drizzle).
	const samarindaCtx = branchContext('samarinda');
	const platform = { env: { DB_SAMARINDA_GROUP: db } } as never;
	for (const route of [PRODUK_POST, KATEGORI_POST, TAMBAHAN_POST]) {
		assert.equal(await write(route, 'POST', { payload: [] }), 400);
	}
	await assert.rejects(
		() => insertProdukRowsForBranch(platform, samarindaCtx, owner, []),
		(err: unknown) =>
			err instanceof DomainError && err.status === 400 && err.code === 'VALIDATION_ERROR'
	);
	await assert.rejects(
		() => insertKategoriRowsForBranch(platform, samarindaCtx, owner, []),
		(err: unknown) =>
			err instanceof DomainError && err.status === 400 && err.code === 'VALIDATION_ERROR'
	);
	await assert.rejects(
		() => insertTambahanRowsForBranch(platform, samarindaCtx, owner, []),
		(err: unknown) =>
			err instanceof DomainError && err.status === 400 && err.code === 'VALIDATION_ERROR'
	);

	for (const payload of [{}, { id: 'p-1', cabang_id: 'balikpapan' }]) {
		assert.equal(await write(PRODUK_PATCH, 'PATCH', { where: { id: 'p-1' }, payload }), 400);
		assert.equal(await write(PRODUK_PATCH, 'PATCH', { where: { ids: 'p-1' }, payload }), 400);
		assert.equal(await write(KATEGORI_PATCH, 'PATCH', { where: { id: 'kat-1' }, payload }), 400);
		assert.equal(await write(TAMBAHAN_PATCH, 'PATCH', { where: { id: 't-1' }, payload }), 400);

		await assert.rejects(
			() => updateProdukForBranch(platform, samarindaCtx, owner, { id: 'p-1' }, payload),
			(err: unknown) =>
				err instanceof DomainError && err.status === 400 && err.code === 'VALIDATION_ERROR'
		);
		await assert.rejects(
			() => updateKategoriRowForBranch(platform, samarindaCtx, owner, 'kat-1', payload),
			(err: unknown) =>
				err instanceof DomainError && err.status === 400 && err.code === 'VALIDATION_ERROR'
		);
		await assert.rejects(
			() => updateTambahanRowForBranch(platform, samarindaCtx, owner, 't-1', payload),
			(err: unknown) =>
				err instanceof DomainError && err.status === 400 && err.code === 'VALIDATION_ERROR'
		);
	}

	// Parameter where.ids / where.id tidak valid, unknown-only PATCH, [null] payload, dan harga hilang -> 400.
	assert.equal(
		await write(PRODUK_PATCH, 'PATCH', {
			where: { ids: [] },
			payload: { harga: 9000 }
		}),
		400
	);
	assert.equal(
		await write(PRODUK_PATCH, 'PATCH', {
			where: { id: '' },
			payload: { harga: 9000 }
		}),
		400
	);
	await assert.rejects(
		() =>
			updateProdukForBranch(
				platform,
				samarindaCtx,
				owner,
				{ ids: [] as unknown as string },
				{ harga: 9000 }
			),
		(err: unknown) =>
			err instanceof DomainError && err.status === 400 && err.code === 'VALIDATION_ERROR'
	);
	await assert.rejects(
		() => updateProdukForBranch(platform, samarindaCtx, owner, { id: '' }, { harga: 9000 }),
		(err: unknown) =>
			err instanceof DomainError && err.status === 400 && err.code === 'VALIDATION_ERROR'
	);
	await assert.rejects(
		() => updateKategoriRowForBranch(platform, samarindaCtx, owner, '', { nama: 'X' }),
		(err: unknown) =>
			err instanceof DomainError && err.status === 400 && err.code === 'VALIDATION_ERROR'
	);
	await assert.rejects(
		() => updateTambahanRowForBranch(platform, samarindaCtx, owner, '  ', { nama: 'X' }),
		(err: unknown) =>
			err instanceof DomainError && err.status === 400 && err.code === 'VALIDATION_ERROR'
	);

	// Unknown-only PATCH body ditolak dengan 400 (bukan 500 Drizzle empty SET).
	assert.equal(
		await write(PRODUK_PATCH, 'PATCH', {
			where: { id: 'p-1' },
			payload: { unknown_col: 123 }
		}),
		400
	);
	assert.equal(
		await write(KATEGORI_PATCH, 'PATCH', {
			where: { id: 'kat-1' },
			payload: { unknown_col: 123 }
		}),
		400
	);
	assert.equal(
		await write(TAMBAHAN_PATCH, 'PATCH', {
			where: { id: 't-1' },
			payload: { unknown_col: 123 }
		}),
		400
	);
	await assert.rejects(
		() => updateProdukForBranch(platform, samarindaCtx, owner, { id: 'p-1' }, { unknown_col: 123 }),
		(err: unknown) =>
			err instanceof DomainError && err.status === 400 && err.code === 'VALIDATION_ERROR'
	);
	await assert.rejects(
		() => updateKategoriRowForBranch(platform, samarindaCtx, owner, 'kat-1', { unknown_col: 123 }),
		(err: unknown) =>
			err instanceof DomainError && err.status === 400 && err.code === 'VALIDATION_ERROR'
	);
	await assert.rejects(
		() => updateTambahanRowForBranch(platform, samarindaCtx, owner, 't-1', { unknown_col: 123 }),
		(err: unknown) =>
			err instanceof DomainError && err.status === 400 && err.code === 'VALIDATION_ERROR'
	);

	// Elemen non-object di payload array ([null] / 'bad') ditolak dengan HttpError 400.
	for (const route of [PRODUK_POST, KATEGORI_POST, TAMBAHAN_POST]) {
		for (const badBody of [{ payload: [null] }, { payload: 'bad' }]) {
			await assert.rejects(
				async () =>
					route({
						url: new URL('http://localhost/api/x'),
						request: new Request('http://localhost/api/x', {
							method: 'POST',
							body: JSON.stringify(badBody)
						}),
						platform: { env: { DB_SAMARINDA_GROUP: db } },
						locals: { authSession: owner }
					} as never),
				(err: unknown) => isHttpError(err, 400)
			);
		}
	}

	// POST /api/produk dan POST /api/tambahan tanpa harga ditolak 400.
	assert.equal(await write(PRODUK_POST, 'POST', { payload: { nama: 'TanpaHarga' } }), 400);
	assert.equal(await write(TAMBAHAN_POST, 'POST', { payload: { nama: 'TanpaHarga' } }), 400);
	await assert.rejects(
		() => insertProdukRowsForBranch(platform, samarindaCtx, owner, [{ nama: 'TanpaHarga' }]),
		(err: unknown) => err instanceof DomainError && err.status === 400
	);
	await assert.rejects(
		() => insertTambahanRowsForBranch(platform, samarindaCtx, owner, [{ nama: 'TanpaHarga' }]),
		(err: unknown) => err instanceof DomainError && err.status === 400
	);

	// Defense-in-depth: pemanggil langsung catalogService tetap dipaksa memakai cabang_id dari BranchContext.
	const directProduk = await insertProdukRowsForBranch(platform, samarindaCtx, owner, [
		{ id: 'p-direct', cabang_id: 'balikpapan', nama: 'Es Coklat', harga: 9000 }
	]);
	assert.equal(directProduk.data[0]?.cabang_id, 'samarinda');
	assert.equal(
		await count(
			"SELECT COUNT(*) AS n FROM produk WHERE id = 'p-direct' AND cabang_id = 'samarinda'"
		),
		1
	);
	assert.equal(
		await count(
			"SELECT COUNT(*) AS n FROM produk WHERE id = 'p-direct' AND cabang_id = 'balikpapan'"
		),
		0
	);

	const directKategori = await insertKategoriRowsForBranch(platform, samarindaCtx, owner, [
		{ id: 'kat-direct', cabang_id: 'balikpapan', nama: 'Kopi' }
	]);
	assert.equal(directKategori.data[0]?.cabang_id, 'samarinda');
	assert.equal(
		await count(
			"SELECT COUNT(*) AS n FROM kategori WHERE id = 'kat-direct' AND cabang_id = 'samarinda'"
		),
		1
	);
	assert.equal(
		await count(
			"SELECT COUNT(*) AS n FROM kategori WHERE id = 'kat-direct' AND cabang_id = 'balikpapan'"
		),
		0
	);

	const directTambahan = await insertTambahanRowsForBranch(platform, samarindaCtx, owner, [
		{ id: 'tam-direct', cabang_id: 'balikpapan', nama: 'Boba', harga: 3000 }
	]);
	assert.equal(directTambahan.data[0]?.cabang_id, 'samarinda');
	assert.equal(
		await count(
			"SELECT COUNT(*) AS n FROM tambahan WHERE id = 'tam-direct' AND cabang_id = 'samarinda'"
		),
		1
	);
	assert.equal(
		await count(
			"SELECT COUNT(*) AS n FROM tambahan WHERE id = 'tam-direct' AND cabang_id = 'balikpapan'"
		),
		0
	);

	// Resep: jumlah wajib angka positif, porsi reguler/jumbo, bahan milik cabang yang sama.
	const resep = (items: Array<Record<string, unknown>>) =>
		write(RESEP_PUT, 'PUT', { payload: items }, '?produk_id=p-1');
	assert.equal(await resep([{ bahan_id: 'b-1', jumlah_per_item: 'abc' }]), 400);
	assert.equal(await resep([{ bahan_id: 'b-1', jumlah_per_item: 10, porsi: 'besar' }]), 400);
	assert.equal(await resep([{ bahan_id: 'b-s2', jumlah_per_item: 10 }]), 400);
	assert.equal(
		await resep([
			{ bahan_id: 'b-1', jumlah_per_item: 120, porsi: 'jumbo', cabang_id: 'balikpapan' }
		]),
		200
	);
	assert.equal(
		await count(
			"SELECT COUNT(*) AS n FROM resep_produk WHERE produk_id = 'p-1' AND cabang_id = 'samarinda' AND porsi = 'jumbo'"
		),
		1
	);

	// Bahan: yield bukan angka ditolak, kolom milik server (biaya per satuan) tidak bisa diisi.
	assert.equal(
		await write(BAHAN_POST, 'POST', { payload: { nama: 'Gula', yield_persen: 'abc' } }),
		400
	);
	assert.equal(
		await write(BAHAN_POST, 'POST', {
			payload: {
				id: 'b-gula',
				nama: 'Gula',
				jumlah_beli_terakhir: 1000,
				biaya_beli_terakhir: 20000,
				biaya_per_satuan: 1
			}
		}),
		200
	);
	assert.equal(
		await count("SELECT COUNT(*) AS n FROM bahan WHERE id = 'b-gula' AND biaya_per_satuan = 20"),
		1
	);

	// Riwayat stok tidak boleh menjadi yatim ketika bahan dihapus.
	await db
		.prepare(
			"INSERT INTO bahan_mutasi (id, cabang_id, bahan_id, delta_jumlah) VALUES ('mut-gula', 'samarinda', 'b-gula', 1)"
		)
		.run();
	assert.equal(await del(BAHAN_DELETE, 'b-gula'), 409);
	assert.equal(
		await count("SELECT COUNT(*) AS n FROM bahan WHERE id = 'b-gula' AND cabang_id = 'samarinda'"),
		1
	);
	assert.equal(
		await count(
			"SELECT COUNT(*) AS n FROM bahan_mutasi WHERE id = 'mut-gula' AND cabang_id = 'samarinda'"
		),
		1
	);
	assert.equal(await del(BAHAN_DELETE, 'b-s2'), 200);
	assert.equal(
		await count("SELECT COUNT(*) AS n FROM bahan WHERE id = 'b-s2' AND cabang_id = 'balikpapan'"),
		1
	);

	// Bahan yang masih dipakai resep menu aktif tetap dilindungi.
	assert.equal(await del(BAHAN_DELETE, 'b-1'), 409);
	// Resep yatim dari penghapusan produk lama tidak memblokir hapus bahan.
	assert.equal(await del(BAHAN_DELETE, 'b-yatim'), 200);

	// Hapus kategori: produk dilepas dan kategori terhapus dalam satu langkah.
	assert.equal(await del(KATEGORI_DELETE, 'kat-1'), 200);
	assert.equal(await count("SELECT COUNT(*) AS n FROM kategori WHERE id = 'kat-1'"), 0);
	assert.equal(
		await count("SELECT COUNT(*) AS n FROM produk WHERE id = 'p-1' AND kategori_id IS NULL"),
		1
	);

	// Hapus produk ikut menghapus resepnya, sehingga bahannya bisa dihapus.
	assert.equal(await del(PRODUK_DELETE, 'p-1'), 200);
	assert.equal(await count("SELECT COUNT(*) AS n FROM resep_produk WHERE produk_id = 'p-1'"), 0);
	assert.equal(await del(BAHAN_DELETE, 'b-1'), 200);

	if (process.argv.includes('--d1')) {
		await db
			.prepare(
				"INSERT INTO bahan(id,cabang_id,nama,satuan) VALUES ('b-race','samarinda','Race','gram')"
			)
			.run();
		await Promise.allSettled([
			del(BAHAN_DELETE, 'b-race'),
			db
				.prepare(
					"INSERT INTO bahan_mutasi(id,cabang_id,bahan_id,delta_jumlah) VALUES ('m-race','samarinda','b-race',1)"
				)
				.run()
		]);
		assert.equal(
			await count(
				"SELECT count(*) AS n FROM bahan_mutasi m LEFT JOIN bahan b ON b.id=m.bahan_id AND b.cabang_id=m.cabang_id WHERE m.id='m-race' AND b.id IS NULL"
			),
			0,
			'concurrent insert/delete cannot orphan history'
		);
		const statements = (path: string) =>
			readFileSync(path, 'utf8')
				.split('--> statement-breakpoint')
				.map((s) => s.trim())
				.filter(Boolean);
		const snapshot = async () =>
			JSON.stringify((await db.prepare('SELECT * FROM bahan_mutasi ORDER BY id').all()).results);
		const original = await snapshot();
		await db.batch(
			statements('scripts/rollback-0046-bahan-mutasi-fk.sql').map((sql) => db.prepare(sql))
		);
		assert.equal(await snapshot(), original, 'rollback preserves all movement fields');
		await db
			.prepare(
				"INSERT INTO bahan_mutasi(id,cabang_id,bahan_id,delta_jumlah) VALUES ('fixture-orphan','samarinda','no-parent',1)"
			)
			.run();
		const withOrphan = await snapshot();
		await assert.rejects(
			db.batch(statements('drizzle/0046_bahan_mutasi_fk_bahan.sql').map((sql) => db.prepare(sql)))
		);
		assert.equal(await snapshot(), withOrphan, 'failed D1 migration must preserve original rows');
		await db
			.prepare("DELETE FROM bahan_mutasi WHERE id='fixture-orphan' AND cabang_id='samarinda'")
			.run();
		await db.batch(
			statements('drizzle/0046_bahan_mutasi_fk_bahan.sql').map((sql) => db.prepare(sql))
		);
		assert.equal(await snapshot(), original, 'D1 migration preserves movement fields');
		assert.equal(
			(await db.prepare('PRAGMA foreign_key_list(bahan_mutasi)').all()).results.length,
			2
		);
		await assert.rejects(
			db
				.prepare(
					"INSERT INTO bahan_mutasi(id,cabang_id,bahan_id,delta_jumlah) VALUES ('fk-cross','balikpapan','b-gula',1)"
				)
				.run()
		);
	}

	console.log(
		'catalog-route-tests: field validation, recipes removed with product, atomic category delete'
	);
} finally {
	await close();
}
