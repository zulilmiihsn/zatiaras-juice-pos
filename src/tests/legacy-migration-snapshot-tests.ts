import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readLegacySnapshot } from '../lib/server/legacyMigrationSnapshot.ts';

import { createTestD1 } from './helpers/testD1';
import { rehearseLegacySales } from '../../scripts/rehearse-legacy-sales.ts';

const args = { project: 'qmlzwklzahcfigjpoavz', token: 'token-ujian' };
const sample = {
	headers: [
		{
			id: 'h1',
			transaction_id: 't1',
			amount: 2000,
			waktu: '2026-11-14T01:00:00Z',
			id_sesi_toko: 's1'
		}
	],
	details: [
		{ id: 'd1', buku_kas_id: 'h1', transaction_id: 't1', produk_id: 'p1', amount: 2000, qty: 1 }
	],
	sessions: [{ id: 's1' }],
	products: [{ id: 'p1' }],
	header_count: 1,
	detail_count: 1,
	session_count: 1,
	product_count: 1,
	orphan_details: 0
};

test('satu query read-only mengambil snapshot terkait tanpa membocorkan token', async () => {
	const fake: typeof fetch = async (_input, init) => {
		const b = JSON.parse(String(init?.body)) as { query: string; read_only: boolean };
		assert.equal(b.read_only, true);
		assert.match(b.query, /2026-12-06 00:00:00\+08/);
		assert.doesNotMatch(b.query, /token-ujian/);
		return Response.json([{ snapshot: sample }]);
	};
	const result = await readLegacySnapshot(args, fake);
	assert.equal(result.headers.length, 1);
	assert.equal(result.details.length, 1);
});

test('mendeteksi detail hilang, nominal tidak cocok, referensi hilang dan orphan', async () => {
	for (const snapshot of [
		{ ...sample, details: [] },
		{ ...sample, details: [{ ...sample.details[0], amount: 1000 }] },
		{ ...sample, products: [] },
		{ ...sample, sessions: [] },
		{ ...sample, orphan_details: 1 }
	]) {
		await assert.rejects(readLegacySnapshot(args, async () => Response.json([{ snapshot }])));
	}
});

test('batch D1 menolak konflik secara atomik dan tidak menggandakan laporan', async () => {
	const waktu = sample.headers[0].waktu;
	const snapshot = {
		headers: [
			{
				...sample.headers[0],
				sumber: 'pos',
				tipe: 'in',
				jenis: 'pendapatan_usaha',
				payment_method: 'tunai',
				created_at: waktu
			}
		],
		details: [{ ...sample.details[0], created_at: waktu }],
		sessions: [{ id: 's1', opening_cash: 0, opening_time: waktu, closing_time: null }],
		products: [{ id: 'p1', name: "Jus 'A'; B" }],
		orphanDetails: 0
	};
	const r = rehearseLegacySales(snapshot, 'berau', undefined, undefined, true);
	const { db, close } = await createTestD1(process.env.LEGACY_TEST_WORKERD === '1');
	try {
		const batch = r.importPlan!.map((sql) => db.prepare(sql));
		await assert.rejects(
			db.batch([
				...batch,
				db.prepare(
					"INSERT INTO pos_impor_supabase(cabang_id,buku_kas_id,transaction_id) VALUES('berau','h1','t1')"
				)
			])
		);
		assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM buku_kas').first('n'), 0);
		assert.equal(
			await db.prepare('SELECT COUNT(*) AS n FROM ringkasan_penjualan_harian').first('n'),
			0
		);
		await db.batch(batch);
		await assert.rejects(db.batch(batch));
		assert.equal(
			await db
				.prepare('SELECT penjualan_kotor FROM ringkasan_penjualan_harian')
				.first('penjualan_kotor'),
			2000
		);
		assert.equal(
			await db.prepare('SELECT nama_produk FROM transaksi_kasir').first('nama_produk'),
			"Jus 'A'; B"
		);
	} finally {
		await close();
	}
	assert.equal(r.inserted, 1);
	assert.equal(r.retryInserted, 0);
	assert.equal(r.daily[0].penjualan_kotor, 2000);
	assert.equal(r.daily[0].jumlah_transaksi, 1);
	assert.throws(
		() =>
			rehearseLegacySales(
				{ ...snapshot, details: [{ ...snapshot.details[0], transaction_id: 'wrong' }] },
				'berau'
			),
		/Detail/
	);
});

test('menolak truncation dan kegagalan API tanpa menampilkan nilai rahasia', async () => {
	await assert.rejects(readLegacySnapshot(args, async () => Response.json([])));
	await assert.rejects(
		readLegacySnapshot(args, async () => new Response('token-ujian', { status: 403 })),
		(e: Error) => !e.message.includes('token-ujian')
	);
});
