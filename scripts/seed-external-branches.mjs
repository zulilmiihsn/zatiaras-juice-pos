/**
 * Seed External Branches Catalog: Balikpapan and Berau.
 *
 * Targets:
 * - Balikpapan ('balikpapan') on DB_BALIKPAPAN_GROUP (zatiaras-balikpapan-group)
 * - Berau ('berau') on DB_BERAU_GROUP (zatiaras-berau-group)
 *
 * Requirements:
 * 1. Single Source of Truth (SSOT) for Jumbo Sizing:
 *    - Standard drinks: harga_jumbo = harga + 8,000
 *    - Premium drinks (Durian, Kurma, Baby Cream, Kiwi): harga_jumbo = harga + 10,000
 *    - Food/retail items: harga_jumbo = NULL
 *    - 'Ukuran Jumbo' stripped from 'ekstra_ids' and NOT inserted into 'tambahan'
 * 2. 7 official categories inserted per branch
 * 3. 18 blank-category items auto-assigned to appropriate categories
 * 4. 12 clean extras inserted into 'tambahan' with valid ingredient linkages
 * 5. 68 master ingredients ('bahan') cloned from Samarinda standard inventory
 * 6. SOP recipes ('resep_produk') generated for all 87 drinks (both reguler & jumbo portions)
 * 7. Default HPP settings ('pengaturan_hpp') initialized
 *
 * Usage:
 *   node scripts/seed-external-branches.mjs          # Local D1
 *   node scripts/seed-external-branches.mjs --remote # Remote Production D1
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseExtraIds } from './seed-external-branches-utils.mjs';
import fruit from './data/external-fruit.mjs';
import otherIngredients from './data/external-ingredients.mjs';
import { buildRecipeForDrink } from './data/external-recipes.mjs';

// Pertahankan urutan ID katalog asal saat menggabungkan kategori.
const rawProducts = ['external-juice', 'external-mixed', 'external-products']
	.flatMap((name) =>
		JSON.parse(readFileSync(new URL('./data/' + name + '.json', import.meta.url), 'utf8'))
	)
	.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

const isRemote = process.argv.includes('--remote');

// Helper to escape SQL values safely
function escapeSql(val) {
	if (val === null || val === undefined) return 'NULL';
	if (typeof val === 'number') return val;
	if (typeof val === 'boolean') return val ? 1 : 0;
	return `'${String(val).replace(/'/g, "''")}'`;
}

// 7 Master Categories
const baseCategories = [
	{
		id: '4bdba4e4-fb04-432b-95bc-d0d2c561fcab',
		nama: 'Aneka Jus Buah dan Sayur',
		deskripsi: 'Jus buah dan sayur segar pilihan'
	},
	{
		id: 'aeffa7d0-ab74-4511-a7dd-177e7409b431',
		nama: 'Aneka Jus Mix',
		deskripsi: 'Kombinasi campuran jus buah dan sayur'
	},
	{
		id: 'c50f807d-3d4a-4f9e-a75e-931f24805983',
		nama: 'Aneka Nonjus (Tea Series)',
		deskripsi: 'Minuman segar teh dan olahan buah'
	},
	{
		id: 'd236a91d-f420-4c50-beda-86a5d8bb1fc1',
		nama: 'Aneka Nonjus (Milky & Es)',
		deskripsi: 'Minuman segar olahan susu dan es segar'
	},
	{
		id: 'fc4e8dfe-d6bf-4888-b9e4-8e322aff5ad2',
		nama: 'Baby Cream',
		deskripsi: 'Minuman lembut baby cream series'
	},
	{
		id: 'e260ae70-a514-46dc-abe8-7590cd23254e',
		nama: 'Menu Kocok',
		deskripsi: 'Minuman kocok kental khas Zatiaras'
	},
	{
		id: '0caf87d5-995b-4c0d-8ca9-f9b28b136fcd',
		nama: 'Camilan dan Pencuci Mulut',
		deskripsi: 'Snack, keripik, puding, dan makanan ringan'
	}
];

// 12 Clean Extras
const baseTambahan = [
	{
		id: '47abf33e-c67f-43cb-9e31-4f1427c78f8e',
		nama: 'Susu UHT',
		harga: 5000,
		bahan_key: 'susu-uht',
		jumlah: 100,
		satuan_resep: 'ml',
		jumlah_dasar: 100
	},
	{
		id: '70798fa5-7b2a-4a51-9920-61493e67e8e0',
		nama: 'Oatmilk',
		harga: 11000,
		bahan_key: 'oatmilk',
		jumlah: 100,
		satuan_resep: 'ml',
		jumlah_dasar: 100
	},
	{
		id: '8307d6d5-83fc-4af7-8e84-cf8016da9818',
		nama: 'Topping Keju',
		harga: 4000,
		bahan_key: 'keju',
		jumlah: 15,
		satuan_resep: 'gram',
		jumlah_dasar: 15
	},
	{
		id: '8b364415-80bf-4c82-8a17-1cf65e29c6a8',
		nama: 'Madu',
		harga: 10000,
		bahan_key: 'madu',
		jumlah: 20,
		satuan_resep: 'ml',
		jumlah_dasar: 20
	},
	{
		id: '90350ad8-5fb2-46e6-9216-8e783dd28bcf',
		nama: 'Topping oat',
		harga: 3000,
		bahan_key: 'oat',
		jumlah: 15,
		satuan_resep: 'gram',
		jumlah_dasar: 15
	},
	{
		id: 'c4560016-8b9c-4f05-8cea-58defbeeaae8',
		nama: 'Topping Cococrunch',
		harga: 4000,
		bahan_key: 'cococrunch',
		jumlah: 15,
		satuan_resep: 'gram',
		jumlah_dasar: 15
	},
	{
		id: 'c6c71c02-e4ee-41ef-9b7c-77cc5e6d8baf',
		nama: 'Yakult',
		harga: 6000,
		bahan_key: 'yakult',
		jumlah: 1,
		satuan_resep: 'botol',
		jumlah_dasar: 1
	},
	{
		id: 'cc9a3925-a8a1-46e4-aeef-5d72fd5280fc',
		nama: 'Topping Milo',
		harga: 4000,
		bahan_key: 'milo-bubuk',
		jumlah: 15,
		satuan_resep: 'gram',
		jumlah_dasar: 15
	},
	{
		id: 'ee0d3f49-3702-44c4-b0be-9ec7a2740316',
		nama: 'Yogurt',
		harga: 13000,
		bahan_key: 'yogurt',
		jumlah: 50,
		satuan_resep: 'ml',
		jumlah_dasar: 50
	},
	{
		id: 'f153654f-5d73-479d-8b88-0f2c657b7808',
		nama: 'Tropicana',
		harga: 4000,
		bahan_key: 'tropicana-slim',
		jumlah: 1,
		satuan_resep: 'sachet',
		jumlah_dasar: 1
	},
	{
		id: 'fd31f91e-be14-4d43-9f2d-be3e62313d9c',
		nama: 'Granola',
		harga: 8000,
		bahan_key: 'granola',
		jumlah: 20,
		satuan_resep: 'gram',
		jumlah_dasar: 20
	},
	{
		id: 'fdb09684-3e7b-466c-9249-ae66cd281f09',
		nama: 'Ciacide',
		harga: 10000,
		bahan_key: 'chia-seed',
		jumlah: 10,
		satuan_resep: 'gram',
		jumlah_dasar: 10
	}
];

const JUMBO_EXTRA_ID = '2573669a-b068-4fe1-baeb-24f8f39c9caa';

// 18 Blank Category Product Mappings
const blankCategoryMapping = {
	'Jeruk peras': '4bdba4e4-fb04-432b-95bc-d0d2c561fcab',
	'Baby dragon': 'fc4e8dfe-d6bf-4888-b9e4-8e322aff5ad2',
	'Es buah jadul': 'd236a91d-f420-4c50-beda-86a5d8bb1fc1',
	'Es milo malaysia': 'd236a91d-f420-4c50-beda-86a5d8bb1fc1',
	'Es Longan leci': 'd236a91d-f420-4c50-beda-86a5d8bb1fc1',
	'Es timun serut': 'd236a91d-f420-4c50-beda-86a5d8bb1fc1',
	'Kacang merah': 'd236a91d-f420-4c50-beda-86a5d8bb1fc1',
	'Choco banana': 'd236a91d-f420-4c50-beda-86a5d8bb1fc1',
	'Orange milky': 'd236a91d-f420-4c50-beda-86a5d8bb1fc1',
	'Honey lemon': 'd236a91d-f420-4c50-beda-86a5d8bb1fc1',
	'Keripik usus': '0caf87d5-995b-4c0d-8ca9-f9b28b136fcd',
	'Rujak bangkok': '0caf87d5-995b-4c0d-8ca9-f9b28b136fcd',
	'Buah potong': '0caf87d5-995b-4c0d-8ca9-f9b28b136fcd',
	'Manisan kiamboy': '0caf87d5-995b-4c0d-8ca9-f9b28b136fcd',
	'Smoothies bowl mango': '0caf87d5-995b-4c0d-8ca9-f9b28b136fcd',
	'Banofie fie': '0caf87d5-995b-4c0d-8ca9-f9b28b136fcd',
	'Buah strawberry': '0caf87d5-995b-4c0d-8ca9-f9b28b136fcd',
	'Salad buah': '0caf87d5-995b-4c0d-8ca9-f9b28b136fcd',
	Blender: '0caf87d5-995b-4c0d-8ca9-f9b28b136fcd'
};

const foodKeywords = [
	'keripik',
	'salad',
	'puding',
	'lumpia',
	'yogurt',
	'buko',
	'pisang coklat',
	'bumbu rujak',
	'madu',
	'blender',
	'banofie',
	'buah potong',
	'buah strawberry',
	'manisan',
	'smoothies bowl',
	'bolu gulung',
	'panada',
	'bakwan',
	'basreng',
	'jelangkote',
	'asinan'
];

function isFoodItem(name, tipe) {
	if (tipe === 'makanan') return true;
	const lower = (name || '').toLowerCase();
	return foodKeywords.some((k) => lower.includes(k));
}

function isPremiumDrink(name) {
	const lower = (name || '').toLowerCase();
	return (
		lower.includes('durian') ||
		lower.includes('kurma') ||
		lower.includes('kiwi') ||
		lower.startsWith('baby')
	);
}

function computeHargaJumbo(product) {
	if (isFoodItem(product.nama, product.tipe)) {
		return null;
	}
	if (isPremiumDrink(product.nama)) {
		return product.harga + 10000;
	}
	return product.harga + 8000;
}

// Master Ingredients (64 Samarinda Standard + 4 Topping Additions)
const masterIngredients = [...fruit, ...otherIngredients];

function generateBranchSql(branchId, bahanPrefix, idTransformer = (id) => id) {
	const lines = [
		`-- Seed Catalog for branch: ${branchId}`,
		'PRAGMA foreign_keys = OFF;',
		`DELETE FROM resep_produk WHERE cabang_id = '${branchId}';`,
		`DELETE FROM produk WHERE cabang_id = '${branchId}';`,
		`DELETE FROM tambahan WHERE cabang_id = '${branchId}';`,
		`DELETE FROM bahan WHERE cabang_id = '${branchId}';`,
		`DELETE FROM kategori WHERE cabang_id = '${branchId}';`,
		`DELETE FROM pengaturan_hpp WHERE cabang_id = '${branchId}';`
	];

	// 1. Kategori
	const categoryIdMap = new Map();
	for (const cat of baseCategories) {
		const newCatId = idTransformer(cat.id);
		categoryIdMap.set(cat.id, newCatId);
		lines.push(`INSERT INTO kategori (id, cabang_id, nama, deskripsi, is_active)
VALUES (${escapeSql(newCatId)}, '${branchId}', ${escapeSql(cat.nama)}, ${escapeSql(cat.deskripsi)}, 1);`);
	}

	// 2. Bahan
	const bahanKeyToId = new Map();
	for (const b of masterIngredients) {
		const fullBahanId = `bhn-${bahanPrefix}-${b.key}`;
		bahanKeyToId.set(b.key, fullBahanId);
		lines.push(`INSERT INTO bahan (
	id, cabang_id, nama, satuan, stok_saat_ini, ambang_stok, is_active,
	biaya_per_satuan, jumlah_beli_terakhir, biaya_beli_terakhir,
	yield_persen, tipe_satuan, isi_per_kemasan, satuan_beli, kategori
) VALUES (
	${escapeSql(fullBahanId)}, '${branchId}', ${escapeSql(b.nama)}, ${escapeSql(b.satuan)},
	${b.stok}, ${b.ambang}, 1,
	${b.biaya}, 1, ${b.biaya * b.isi},
	100, ${escapeSql(b.tipe)}, ${b.isi},
	${escapeSql(b.beli)}, ${escapeSql(b.kat)}
);`);
	}

	// 3. Tambahan
	const tambahanIdMap = new Map();
	for (const t of baseTambahan) {
		const newTambahanId = idTransformer(t.id);
		tambahanIdMap.set(t.id, newTambahanId);
		const linkedBahanId = bahanKeyToId.get(t.bahan_key) || null;
		lines.push(`INSERT INTO tambahan (
	id, cabang_id, nama, harga, is_active,
	bahan_id, jumlah_bahan, satuan_resep, jumlah_dasar_per_item
) VALUES (
	${escapeSql(newTambahanId)}, '${branchId}', ${escapeSql(t.nama)}, ${t.harga}, 1,
	${escapeSql(linkedBahanId)}, ${t.jumlah}, ${escapeSql(t.satuan_resep)}, ${t.jumlah_dasar}
);`);
	}

	// 4. Produk & Resep
	for (const p of rawProducts) {
		const newProdId = idTransformer(p.id);
		let targetCatId = p.kategori_id;
		if (!targetCatId) {
			targetCatId = blankCategoryMapping[p.nama] || '0caf87d5-995b-4c0d-8ca9-f9b28b136fcd';
		}
		const finalCatId = categoryIdMap.get(targetCatId) || targetCatId;
		const isFood = isFoodItem(p.nama, p.tipe);
		const finalTipe = isFood ? 'makanan' : 'minuman';
		const hargaJumbo = computeHargaJumbo(p);

		// Clean and map ekstra_ids
		let mappedEkstraIds = [];
		if (!isFood) {
			mappedEkstraIds = parseExtraIds(p.ekstra_ids, String(p.nama ?? 'tanpa nama'))
				.filter((eid) => eid !== JUMBO_EXTRA_ID)
				.map((eid) => tambahanIdMap.get(eid) || eid);
		}

		lines.push(`INSERT INTO produk (
	id, cabang_id, nama, harga, harga_jumbo, kategori_id, tipe,
	gambar, ekstra_ids, is_active, lacak_stok, lacak_bahan
) VALUES (
	${escapeSql(newProdId)}, '${branchId}', ${escapeSql(p.nama)}, ${p.harga},
	${escapeSql(hargaJumbo)}, ${escapeSql(finalCatId)}, ${escapeSql(finalTipe)},
	NULL, ${escapeSql(JSON.stringify(mappedEkstraIds))}, 1, ${isFood ? 1 : 0}, ${isFood ? 0 : 1}
);`);

		// Resep produk (drinks only)
		if (!isFood) {
			const recipe = buildRecipeForDrink(p.nama);
			if (recipe?.reguler) {
				for (const r of recipe.reguler) {
					const bId = bahanKeyToId.get(r.bahan_key);
					if (!bId) continue;
					const recipeId = `rsp-${branchId}-${newProdId.slice(0, 8)}-reg-${r.bahan_key}`;
					lines.push(`INSERT INTO resep_produk (
	id, cabang_id, produk_id, bahan_id, porsi, jumlah_per_item, satuan_resep, jumlah_dasar_per_item
) VALUES (
	${escapeSql(recipeId)}, '${branchId}', ${escapeSql(newProdId)}, ${escapeSql(bId)},
	'reguler', ${r.jumlah}, ${escapeSql(r.satuan_resep)}, ${r.jumlah_dasar}
);`);
				}
			}

			if (recipe?.jumbo && hargaJumbo !== null) {
				for (const r of recipe.jumbo) {
					const bId = bahanKeyToId.get(r.bahan_key);
					if (!bId) continue;
					const recipeId = `rsp-${branchId}-${newProdId.slice(0, 8)}-jmb-${r.bahan_key}`;
					lines.push(`INSERT INTO resep_produk (
	id, cabang_id, produk_id, bahan_id, porsi, jumlah_per_item, satuan_resep, jumlah_dasar_per_item
) VALUES (
	${escapeSql(recipeId)}, '${branchId}', ${escapeSql(newProdId)}, ${escapeSql(bId)},
	'jumbo', ${r.jumlah}, ${escapeSql(r.satuan_resep)}, ${r.jumlah_dasar}
);`);
				}
			}
		}
	}

	// 5. Pengaturan HPP
	const rincianBiaya = JSON.stringify([
		{ id: 'sewa', nama: 'Sewa Lapak / Kios', nominal: 1000000 },
		{ id: 'gaji', nama: 'Gaji Karyawan', nominal: 1000000 },
		{ id: 'listrik', nama: 'Listrik', nominal: 100000 },
		{ id: 'air', nama: 'Air Bersih (Cuci / PDAM)', nominal: 100000 },
		{ id: 'kemasan', nama: 'Kemasan (Cup, Tutup, Sedotan, Kresek)', nominal: 600000 },
		{ id: 'es_batu', nama: 'Es Batu Kristal', nominal: 200000 },
		{ id: 'air_galon', nama: 'Air Galon (Blender)', nominal: 150000 }
	]);

	lines.push(`INSERT INTO pengaturan_hpp (
	id, cabang_id, sewa_bulanan, listrik_bulanan, air_bulanan, gaji_bulanan,
	lainnya_bulanan, target_item_bulanan, rincian_biaya
) VALUES (
	'${branchId}:default', '${branchId}', 1000000, 100000, 100000, 1000000,
	3150000, 750, ${escapeSql(rincianBiaya)}
);`);

	return lines.join('\n');
}

function executeD1(dbTarget, sqlContent, isRemoteTarget) {
	const tempFile = join(tmpdir(), `seed-${randomUUID()}.sql`);
	writeFileSync(tempFile, sqlContent, 'utf8');

	const targetArgs = isRemoteTarget
		? [dbTarget, '--remote', `--file=${tempFile}`, '--yes']
		: [dbTarget, '--local', '--config=wrangler.pages.jsonc', `--file=${tempFile}`, '--yes'];

	console.log(`Executing SQL on ${dbTarget} (${isRemoteTarget ? 'REMOTE' : 'LOCAL'})...`);
	const proc = spawnSync('pnpm', ['exec', 'wrangler', 'd1', 'execute', ...targetArgs], {
		stdio: 'pipe',
		encoding: 'utf8',
		shell: process.platform === 'win32'
	});

	try {
		unlinkSync(tempFile);
	} catch (error) {
		console.warn(
			'WARNING: proses D1 selesai, tetapi file SQL sementara gagal dihapus.',
			error instanceof Error ? error.message : String(error)
		);
	}

	if (proc.status !== 0) {
		console.error(`Failed executing SQL on ${dbTarget}:`);
		console.error(proc.stderr || proc.stdout);
		throw new Error(`Wrangler execution failed with status ${proc.status}`);
	}

	console.log(`Successfully executed batch on ${dbTarget}!`);
}

async function main() {
	console.log(`=== STARTING SEED FOR BALIKPAPAN AND BERAU (${isRemote ? 'REMOTE' : 'LOCAL'}) ===`);

	// 1. Generate SQL for Balikpapan
	console.log('\n[1/2] Generating catalog for Balikpapan (balikpapan)...');
	const sqlBpp1 = generateBranchSql('balikpapan', 'bpp', (id) => id);

	// 2. Generate Berau before any D1 write so bad catalog input cannot leave a partial seed.
	console.log('\n[2/2] Generating catalog for Berau (berau)...');
	const sqlBerau = generateBranchSql('berau', 'bru', (id) => id);

	const bppDbTarget = isRemote ? 'zatiaras-balikpapan-group' : 'DB_BALIKPAPAN_GROUP';
	executeD1(bppDbTarget, sqlBpp1, isRemote);

	const berauDbTarget = isRemote ? 'zatiaras-berau-group' : 'DB_BERAU_GROUP';
	executeD1(berauDbTarget, sqlBerau, isRemote);

	console.log('\n=== SEEDING COMPLETED SUCCESSFULLY FOR ALL BRANCHES! ===');
}

main().catch((err) => {
	console.error('Seeding process failed:', err);
	process.exit(1);
});
