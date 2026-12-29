/**
 * Menu publik khusus baca untuk situs pesan: nama, harga, harga jumbo, dan ketersediaan per cabang.
 * Sengaja sempit (tanpa stok mentah, bahan, atau data penjualan) supaya kontraknya tetap stabil
 * walau tabel POS berubah. Situs pesan menyimpan hasilnya di cache, jadi bacaan D1 tetap sedikit.
 */
import { branchContext, getD1Database } from '../branchResolver';
import { extractBranchFromProductImageKey, isPublicProductImageKey } from '../r2ObjectPolicy';
import { loadBranchStockPolicy } from '../stock/branchStockPolicy';
import { getWebStockAvailability } from '$lib/services/stockAlertService';
import { DELETED_PRODUCT_TYPE } from '../kiosk/kioskInventory';
import { branchForOutlet, productKey } from './mapping';
import { WebOrderError, type WebOrderAddOn } from './types';

export interface PublicMenuItem {
	id: string;
	category: string | null;
	imageKey?: string;
	name: string;
	price: number;
	/** Harga jumbo bila ditetapkan di POS; null = situs memakai selisih jumbo standarnya. */
	jumboPrice: number | null;
	available: boolean;
	/** Batas unit untuk validasi di server situs pesan, hanya bila stok produk atau bahannya dilacak. */
	availableQty?: number;
	addOns?: WebOrderAddOn[];
}

export interface PublicMenu {
	outletId: string;
	stockMode: 'tracked' | 'ignored';
	items: PublicMenuItem[];
}

interface ProductRow {
	id: string;
	kategori: string | null;
	gambar: string | null;
	nama: string;
	harga: number;
	harga_jumbo: number | null;
	stok: number | null;
	lacak_stok: number | null;
	lacak_bahan: number | null;
	is_active: number | null;
	extras: string;
}

type StockArgs = Parameters<typeof getWebStockAvailability>;

export async function loadPublicMenu(
	platform: App.Platform | undefined,
	outletId: string,
	/** Penerimaan pesanan memeriksa penugasan tambahan saja; stoknya diputuskan checkout. */
	includeSoldOutAddOns = false
): Promise<PublicMenu> {
	const resolved = branchForOutlet(outletId);
	if (!resolved) throw new WebOrderError(404, 'Outlet tidak dikenal');
	const branch = branchContext(resolved);
	const db = getD1Database(platform?.env, branch);
	const { mode } = await loadBranchStockPolicy(platform, branch);
	const [ingredients, recipes] =
		mode === 'tracked'
			? await db.batch<unknown>([
					db
						.prepare(
							'SELECT id, nama, stok_saat_ini FROM bahan WHERE cabang_id = ? AND is_active = 1'
						)
						.bind(branch),
					db
						.prepare(
							`SELECT produk_id, bahan_id, porsi, jumlah_per_item, jumlah_dasar_per_item
							 FROM resep_produk WHERE cabang_id = ?`
						)
						.bind(branch)
				])
			: [];
	const { results } = await db
		.prepare(
			`SELECT p.id, k.nama AS kategori, p.nama, p.harga, p.harga_jumbo, p.stok, p.lacak_stok, p.lacak_bahan, p.is_active, p.gambar,
			    (SELECT json_group_array(json_object('id', t.id, 'name', t.nama, 'price', t.harga))
			       FROM tambahan t
			      WHERE t.cabang_id = p.cabang_id AND t.is_active = 1 AND t.harga >= 0
			        AND (? OR t.bahan_id IS NULL OR COALESCE(t.jumlah_dasar_per_item, t.jumlah_bahan, 0) <= COALESCE(
			          (SELECT b.stok_saat_ini FROM bahan b WHERE b.id = t.bahan_id AND b.cabang_id = t.cabang_id AND b.is_active = 1), 0))
			        AND t.id IN (
			          SELECT CAST(value AS TEXT)
			          FROM json_each(CASE WHEN json_valid(p.ekstra_ids) THEN p.ekstra_ids ELSE '[]' END)
			          WHERE typeof(key) = 'integer' AND type IN ('integer', 'text')
			        )
			    ) AS extras
			 FROM produk p LEFT JOIN kategori k ON k.id = p.kategori_id AND k.cabang_id = p.cabang_id AND k.is_active = 1
			 WHERE p.cabang_id = ? AND p.tipe IS NOT ? ORDER BY p.nama, p.id`
		)
		.bind(includeSoldOutAddOns || mode === 'ignored' ? 1 : 0, branch, DELETED_PRODUCT_TYPE)
		.all<ProductRow>();
	const recipeIndex = new Map<string, StockArgs[2]>();
	const ingredientIndex = new Map(
		(ingredients?.results as StockArgs[1] | undefined)?.map((row) => [String(row.id), row])
	);
	for (const row of (recipes?.results ?? []) as StockArgs[2]) {
		const id = String(row.produk_id);
		const group = recipeIndex.get(id) ?? [];
		group.push(row);
		recipeIndex.set(id, group);
	}
	const rows = results ?? [];
	const activeNames = new Set(
		rows.filter((row) => row.is_active === 1).map((row) => productKey(row.nama))
	);
	const items = rows
		.filter((row) => Number(row.harga) > 0)
		// Situs mencocokkan menu lewat nama: menu habis tidak boleh menutupi menu aktif senama.
		.filter((row) => row.is_active === 1 || !activeNames.has(productKey(row.nama)))
		.map((row) => {
			const addOns = (JSON.parse(row.extras) as WebOrderAddOn[])
				.filter(
					(a) =>
						a.id &&
						a.id.length <= 128 &&
						a.id.trim() === a.id &&
						a.name.trim() &&
						Number.isSafeInteger(a.price)
				)
				.sort((a, b) => a.name.localeCompare(b.name, 'id') || a.id.localeCompare(b.id));
			const match = /^\/api\/upload\?key=([^&]+)$/.exec(row.gambar ?? '');
			let imageKey: string | undefined;
			if (match) {
				try {
					const key = decodeURIComponent(match[1]);
					if (isPublicProductImageKey(key) && extractBranchFromProductImageKey(key) === branch)
						imageKey = key;
				} catch {
					// Broken legacy references do not block catalog browsing.
				}
			}
			const rowsForProduct = recipeIndex.get(row.id) ?? [];
			const stock =
				mode === 'tracked'
					? getWebStockAvailability(
							row,
							rowsForProduct.flatMap((r) => ingredientIndex.get(String(r.bahan_id)) ?? []),
							rowsForProduct
						).availableStock
					: null;
			const availableQty = stock === null ? undefined : Math.floor(stock);
			return {
				...(availableQty !== undefined ? { availableQty } : {}),
				...(imageKey ? { imageKey } : {}),
				...(addOns.length ? { addOns } : {}),
				id: row.id,
				category: row.kategori ?? null,
				name: row.nama,
				price: Math.round(Number(row.harga)),
				jumboPrice: Number(row.harga_jumbo) > 0 ? Math.round(Number(row.harga_jumbo)) : null,
				// Tetap dikirim saat pemilik menandainya habis, supaya situs menampilkannya terkunci.
				// Saat stok dipantau, produk juga habis bila saldonya atau bahan resepnya tidak cukup.
				available: row.is_active === 1 && (availableQty === undefined || availableQty > 0)
			};
		});
	return { outletId, items, stockMode: mode };
}
