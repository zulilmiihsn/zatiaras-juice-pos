/**
 * Seeding data menu resmi Zatiaras Juice cabang Samarinda
 * Sumber: docs/reference/daftar-menu-2026-06-18.pdf & docs/reference/sop-porsi-2026-06-18.pdf
 *
 * Penggunaan:
 *   node scripts/seed-samarinda-menu.mjs          # Seed ke local D1
 *   node scripts/seed-samarinda-menu.mjs --remote # Seed ke remote production D1
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import juice from './data/samarinda-juice.mjs';
import mixed from './data/samarinda-mixed.mjs';
import otherMenu from './data/samarinda-other-menu.mjs';

const isRemote = process.argv.includes('--remote');
const DB_NAME = 'zatiaras-samarinda-group';
const CABANG_ID = 'samarinda';

const categories = [
	{
		id: 'kat-smd-jus-buah',
		nama: 'Aneka Jus Buah dan Sayur',
		deskripsi: 'Jus buah dan sayur segar pilihan'
	},
	{
		id: 'kat-smd-jus-mix',
		nama: 'Aneka Jus Mix',
		deskripsi: 'Kombinasi campuran jus buah dan sayur'
	},
	{
		id: 'kat-smd-nonjus',
		nama: 'Aneka Nonjus',
		deskripsi: 'Minuman segar non-jus dan olahan susu'
	},
	{
		id: 'kat-smd-baby-cream',
		nama: 'Baby Cream',
		deskripsi: 'Minuman lembut baby cream series'
	},
	{
		id: 'kat-smd-menu-kocok',
		nama: 'Menu Kocok',
		deskripsi: 'Minuman kocok kental khas Zatiaras'
	},
	{
		id: 'kat-smd-camilan',
		nama: 'Camilan dan Pencuci Mulut',
		deskripsi: 'Snack, keripik, puding, dan pencuci mulut'
	}
];

const extras = [
	{ id: '0f4be123-01f7-40bb-954a-b253ad334710', nama: 'Kripik singkong mbok nur', harga: 13000 },
	{ id: '0ffe4a9f-65dd-4c67-ae6c-257bbf874103', nama: 'Yoghurt', harga: 12000 },
	{ id: '22105d6e-de2c-48eb-aa90-c15dc5ee3756', nama: 'Madu', harga: 10000 },
	{ id: '229cf3f2-8e0b-45ed-806c-d2635e0ffd62', nama: 'Topping Oreo', harga: 5000 },
	{ id: '3b71b097-682b-41d8-a24e-85efe5e5a90a', nama: 'Durian', harga: 10000 },
	{ id: '42d522cc-d9bb-4d08-baa2-de5818349595', nama: 'Yakult', harga: 12000 },
	{ id: '47e6b1ed-9d48-4d7b-a5a7-ecfbb491f213', nama: 'Topping Keju', harga: 5000 },
	{ id: '679787da-3b1d-4a00-bcd7-0e8040c829de', nama: 'Susu UHT Kecil', harga: 5000 },
	{ id: '7bfc6368-5e9d-4cc6-b52c-c6dcdad2f9ff', nama: 'Susu UHT Jumbo', harga: 7000 },
	{ id: 'af85e0c4-3a26-4092-ba75-277bc590c8e4', nama: 'Kripik pisang mbok nur', harga: 18000 },
	{ id: 'b0c6ddf3-860f-4c96-bede-bef1dae4b98f', nama: 'Topping Milo', harga: 5000 },
	{ id: 'e1692dca-8581-4c89-87cd-1718e3ad9e7d', nama: 'Topping Cococrunch', harga: 5000 },
	{ id: 'e2d886eb-201e-4339-8c83-3d2260598b75', nama: 'Tropicana kecil', harga: 5000 },
	{ id: 'f4274f04-f2f9-485b-8d26-e17185424acf', nama: 'Tropicana Jumbo', harga: 6000 }
];

// 95 Produk Resmi Samarinda
const products = [...juice, ...mixed, ...otherMenu];

function escapeSql(val) {
	if (val === null || val === undefined) return 'NULL';
	if (typeof val === 'number') return val;
	if (typeof val === 'boolean') return val ? 1 : 0;
	return `'${String(val).replace(/'/g, "''")}'`;
}

function generateSql() {
	const lines = [];

	// Hapus produk dan kategori UAT dummy jika ada
	lines.push(`DELETE FROM produk WHERE id = 'uat-produk-es-teh' AND cabang_id = '${CABANG_ID}';`);
	lines.push(`DELETE FROM kategori WHERE id = 'uat-cat-minuman' AND cabang_id = '${CABANG_ID}';`);
	lines.push(
		`DELETE FROM resep_produk WHERE produk_id = 'uat-produk-es-teh' AND cabang_id = '${CABANG_ID}';`
	);

	// Insert Kategori
	for (const kat of categories) {
		lines.push(`INSERT INTO kategori (id, cabang_id, nama, deskripsi, is_active)
VALUES (${escapeSql(kat.id)}, '${CABANG_ID}', ${escapeSql(kat.nama)}, ${escapeSql(kat.deskripsi)}, 1)
ON CONFLICT (id) DO UPDATE SET
	nama = excluded.nama,
	deskripsi = excluded.deskripsi,
	is_active = 1,
	updated_at = CURRENT_TIMESTAMP;`);
	}

	// Insert Extras / Tambahan
	for (const ext of extras) {
		lines.push(`INSERT INTO tambahan (id, cabang_id, nama, harga, is_active)
VALUES (${escapeSql(ext.id)}, '${CABANG_ID}', ${escapeSql(ext.nama)}, ${ext.harga}, 1)
ON CONFLICT (id) DO UPDATE SET
	nama = excluded.nama,
	harga = excluded.harga,
	is_active = 1,
	updated_at = CURRENT_TIMESTAMP;`);
	}

	// Insert 95 Produk
	for (const prod of products) {
		lines.push(`INSERT INTO produk (id, cabang_id, nama, harga, harga_jumbo, kategori_id, tipe, deskripsi, ekstra_ids, is_active, lacak_stok, lacak_bahan)
VALUES (
	${escapeSql(prod.id)},
	'${CABANG_ID}',
	${escapeSql(prod.nama)},
	${prod.harga},
	${escapeSql(prod.jumbo)},
	${escapeSql(prod.kat)},
	${escapeSql(prod.tipe)},
	${escapeSql(prod.deskripsi || null)},
	${escapeSql(prod.extras)},
	1,
	0,
	0
)
ON CONFLICT (id) DO UPDATE SET
	nama = excluded.nama,
	harga = excluded.harga,
	harga_jumbo = excluded.harga_jumbo,
	kategori_id = excluded.kategori_id,
	tipe = excluded.tipe,
	deskripsi = excluded.deskripsi,
	ekstra_ids = excluded.ekstra_ids,
	is_active = 1,
	updated_at = CURRENT_TIMESTAMP;`);
	}

	return lines.join('\n');
}

async function main() {
	console.log(`Starting Samarinda menu seeding (Target: ${isRemote ? 'REMOTE' : 'LOCAL'})...`);
	console.log(
		`Categories: ${categories.length}, Extras: ${extras.length}, Products: ${products.length}`
	);

	const sqlContent = generateSql();
	const tempSqlFile = join(tmpdir(), `zatiaras-seed-smd-${randomUUID()}.sql`);
	writeFileSync(tempSqlFile, sqlContent, 'utf8');

	const targetArgs = isRemote
		? [DB_NAME, '--remote', `--file=${tempSqlFile}`, '--yes']
		: [
				'DB_SAMARINDA_GROUP',
				'--local',
				'--config=wrangler.pages.jsonc',
				`--file=${tempSqlFile}`,
				'--yes'
			];

	console.log(`Executing wrangler d1 execute...`);
	const proc = spawnSync('npx', ['wrangler', 'd1', 'execute', ...targetArgs], {
		stdio: 'pipe',
		encoding: 'utf8',
		shell: process.platform === 'win32'
	});

	try {
		unlinkSync(tempSqlFile);
	} catch (error) {
		console.warn(
			'WARNING: proses D1 selesai, tetapi file SQL sementara gagal dihapus.',
			error instanceof Error ? error.message : String(error)
		);
	}

	if (proc.status !== 0) {
		console.error('Error executing seed:');
		console.error(proc.stderr || proc.stdout);
		process.exit(1);
	}

	console.log('Seed executed successfully!');
	console.log(proc.stdout?.slice(0, 500) || 'OK');
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
