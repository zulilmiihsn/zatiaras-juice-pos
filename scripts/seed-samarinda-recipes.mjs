/**
 * Seeding master data bahan baku dan resep (SOP Porsi) Zatiaras Juice cabang Samarinda
 * Sumber: docs/reference/daftar-menu-2026-06-18.pdf & docs/reference/sop-porsi-2026-06-18.pdf
 *
 * Menghubungkan seluruh 95 menu resmi Samarinda dan 7 extras ke resep bahan baku D1.
 *
 * Penggunaan:
 *   node scripts/seed-samarinda-recipes.mjs          # Seed ke local D1
 *   node scripts/seed-samarinda-recipes.mjs --remote # Seed ke remote production D1
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import fruit from './data/samarinda-fruit.mjs';
import otherIngredients from './data/samarinda-ingredients.mjs';
import juice from './data/samarinda-juice-recipes.mjs';
import mixed from './data/samarinda-mixed-recipes.mjs';
import otherRecipes from './data/samarinda-other-recipes.mjs';

const isRemote = process.argv.includes('--remote');
const DB_NAME = 'zatiaras-samarinda-group';
const CABANG_ID = 'samarinda';

// Master Data Bahan Baku Samarinda
const ingredients = [...fruit, ...otherIngredients];

// Resep 95 Produk Resmi Samarinda
const productRecipes = [...juice, ...mixed, ...otherRecipes];

// Definisi Bahan untuk 16 Tambahan / Extras Resmi
const extrasMaterials = [
	{
		id: '0f4be123-01f7-40bb-954a-b253ad334710',
		bahan_id: 'bhn-smd-kripik-singkong-mbok-nur',
		jumlah: 1,
		satuan_resep: 'pack',
		jumlah_dasar: 1
	},
	{
		id: 'af85e0c4-3a26-4092-ba75-277bc590c8e4',
		bahan_id: 'bhn-smd-kripik-pisang-mbok-nur',
		jumlah: 1,
		satuan_resep: 'pack',
		jumlah_dasar: 1
	},
	{
		id: '47e6b1ed-9d48-4d7b-a5a7-ecfbb491f213',
		bahan_id: 'bhn-smd-keju',
		jumlah: 20,
		satuan_resep: 'gram',
		jumlah_dasar: 20
	},
	{
		id: 'b0c6ddf3-860f-4c96-bede-bef1dae4b98f',
		bahan_id: 'bhn-smd-milo-bubuk',
		jumlah: 15,
		satuan_resep: 'gram',
		jumlah_dasar: 15
	},
	{
		id: '229cf3f2-8e0b-45ed-806c-d2635e0ffd62',
		bahan_id: 'bhn-smd-oreo',
		jumlah: 20,
		satuan_resep: 'gram',
		jumlah_dasar: 20
	},
	{
		id: 'e1692dca-8581-4c89-87cd-1718e3ad9e7d',
		bahan_id: 'bhn-smd-cococrunch',
		jumlah: 20,
		satuan_resep: 'gram',
		jumlah_dasar: 20
	},
	{
		id: '3b71b097-682b-41d8-a24e-85efe5e5a90a',
		bahan_id: 'bhn-smd-durian',
		jumlah: 83.33,
		satuan_resep: 'gram',
		jumlah_dasar: 83.33
	},
	{
		id: '22105d6e-de2c-48eb-aa90-c15dc5ee3756',
		bahan_id: 'bhn-smd-madu',
		jumlah: 20,
		satuan_resep: 'ml',
		jumlah_dasar: 20
	},
	{
		id: '0ffe4a9f-65dd-4c67-ae6c-257bbf874103',
		bahan_id: 'bhn-smd-yogurt',
		jumlah: 80,
		satuan_resep: 'ml',
		jumlah_dasar: 80
	},
	{
		id: '42d522cc-d9bb-4d08-baa2-de5818349595',
		bahan_id: 'bhn-smd-yakult',
		jumlah: 1,
		satuan_resep: 'botol',
		jumlah_dasar: 1
	},
	{
		id: '679787da-3b1d-4a00-bcd7-0e8040c829de',
		bahan_id: 'bhn-smd-susu-uht',
		jumlah: 60,
		satuan_resep: 'ml',
		jumlah_dasar: 60
	},
	{
		id: '7bfc6368-5e9d-4cc6-b52c-c6dcdad2f9ff',
		bahan_id: 'bhn-smd-susu-uht',
		jumlah: 100,
		satuan_resep: 'ml',
		jumlah_dasar: 100
	},
	{
		id: 'e2d886eb-201e-4339-8c83-3d2260598b75',
		bahan_id: 'bhn-smd-tropicana-slim',
		jumlah: 1,
		satuan_resep: 'sachet',
		jumlah_dasar: 1
	},
	{
		id: 'f4274f04-f2f9-485b-8d26-e17185424acf',
		bahan_id: 'bhn-smd-tropicana-slim',
		jumlah: 2,
		satuan_resep: 'sachet',
		jumlah_dasar: 2
	}
];

function escapeSql(val) {
	if (val === null || val === undefined) return 'NULL';
	if (typeof val === 'number') return val;
	if (typeof val === 'boolean') return val ? 1 : 0;
	return `'${String(val).replace(/'/g, "''")}'`;
}

function generateSql() {
	const lines = [];

	// 1. Bersihkan resep lama cabang Samarinda secara total
	lines.push(`DELETE FROM resep_produk WHERE cabang_id = '${CABANG_ID}';`);

	// 2. Insert/Update Bahan Baku
	for (const b of ingredients) {
		lines.push(`INSERT INTO bahan (
	id, cabang_id, nama, satuan, tipe_satuan, isi_per_kemasan, satuan_beli,
	kategori, stok_saat_ini, ambang_stok, yield_persen, biaya_per_satuan,
	jumlah_beli_terakhir, biaya_beli_terakhir, is_active
) VALUES (
	${escapeSql(b.id)}, '${CABANG_ID}', ${escapeSql(b.nama)}, ${escapeSql(b.satuan)},
	${escapeSql(b.tipe_satuan)}, ${b.isi}, ${escapeSql(b.satuan_beli)}, ${escapeSql(b.kategori)},
	${b.stok}, ${b.ambang}, 100, ${b.biaya}, ${b.isi}, ${b.isi * b.biaya}, 1
)
ON CONFLICT (id) DO UPDATE SET
	nama = excluded.nama,
	satuan = excluded.satuan,
	tipe_satuan = excluded.tipe_satuan,
	isi_per_kemasan = excluded.isi_per_kemasan,
	satuan_beli = excluded.satuan_beli,
	kategori = excluded.kategori,
	biaya_per_satuan = excluded.biaya_per_satuan,
	is_active = 1,
	updated_at = CURRENT_TIMESTAMP;`);
	}

	// Hapus bahan lama yang tidak dipakai
	const ingredientIdsList = ingredients.map((b) => escapeSql(b.id)).join(', ');
	lines.push(
		`DELETE FROM bahan WHERE cabang_id = '${CABANG_ID}' AND id NOT IN (${ingredientIdsList});`
	);

	const productIdsList = productRecipes.map((p) => escapeSql(p.id)).join(', ');

	// 3. Masukkan resep produk
	for (const pr of productRecipes) {
		if (pr.reguler) {
			for (const r of pr.reguler) {
				const id = `rsp-${CABANG_ID}-${pr.id}-reg-${r.bahan_id.replace('bhn-smd-', '')}`;
				lines.push(`INSERT INTO resep_produk (
	id, cabang_id, produk_id, bahan_id, porsi, jumlah_per_item, satuan_resep, jumlah_dasar_per_item
) VALUES (
	${escapeSql(id)}, '${CABANG_ID}', ${escapeSql(pr.id)}, ${escapeSql(r.bahan_id)},
	'reguler', ${r.jumlah}, ${escapeSql(r.satuan_resep)}, ${r.jumlah_dasar}
);`);
			}
		}

		if (pr.jumbo) {
			for (const r of pr.jumbo) {
				const id = `rsp-${CABANG_ID}-${pr.id}-jmb-${r.bahan_id.replace('bhn-smd-', '')}`;
				lines.push(`INSERT INTO resep_produk (
	id, cabang_id, produk_id, bahan_id, porsi, jumlah_per_item, satuan_resep, jumlah_dasar_per_item
) VALUES (
	${escapeSql(id)}, '${CABANG_ID}', ${escapeSql(pr.id)}, ${escapeSql(r.bahan_id)},
	'jumbo', ${r.jumlah}, ${escapeSql(r.satuan_resep)}, ${r.jumlah_dasar}
);`);
			}
		}
	}

	// 4. Update Tambahan / Extras dengan bahan_id & konsumsi bahan
	for (const ext of extrasMaterials) {
		lines.push(`UPDATE tambahan
SET bahan_id = ${escapeSql(ext.bahan_id)},
    jumlah_bahan = ${ext.jumlah},
    satuan_resep = ${escapeSql(ext.satuan_resep)},
    jumlah_dasar_per_item = ${ext.jumlah_dasar},
    updated_at = CURRENT_TIMESTAMP
WHERE cabang_id = '${CABANG_ID}' AND id = ${escapeSql(ext.id)};`);
	}

	// 5. Aktifkan lacak_bahan = 1 pada 95 produk Samarinda
	lines.push(
		`UPDATE produk SET lacak_bahan = 1 WHERE cabang_id = '${CABANG_ID}' AND id IN (${productIdsList});`
	);

	return lines.join('\n');
}

async function main() {
	console.log(
		`Starting Samarinda recipe seeding (Target: ${isRemote ? 'REMOTE PRODUCTION' : 'LOCAL'})...`
	);
	console.log(
		`Ingredients: ${ingredients.length}, Product Recipes: ${productRecipes.length}, Extras Mappings: ${extrasMaterials.length}`
	);

	const sqlContent = generateSql();
	const tempSqlFile = join(tmpdir(), `zatiaras-seed-recipes-${randomUUID()}.sql`);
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

	console.log('Recipe seed executed successfully!');
	console.log(proc.stdout?.slice(0, 500) || 'OK');
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
