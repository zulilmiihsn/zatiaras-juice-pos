/**
 * Menu publik khusus baca untuk situs pesan: nama, harga, harga jumbo, dan ketersediaan per cabang.
 * Sengaja sempit (tanpa stok mentah, bahan, atau data penjualan) supaya kontraknya tetap stabil
 * walau tabel POS berubah. Situs pesan menyimpan hasilnya di cache, jadi bacaan D1 tetap sedikit.
 */
import { branchContext, getD1Database } from '../branchResolver';
import { extractBranchFromProductImageKey, isPublicProductImageKey } from '../r2ObjectPolicy';
import { loadBranchStockPolicy } from '../stock/branchStockPolicy';
import { branchForOutlet } from './mapping';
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
	/** Batas unit untuk validasi di server situs pesan, hanya untuk produk yang dilacak. */
	availableQty?: number;
	addOns?: WebOrderAddOn[];
}

export interface PublicMenu {
	outletId: string;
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
	extras: string;
}

export async function loadPublicMenu(
	platform: App.Platform | undefined,
	outletId: string
): Promise<PublicMenu> {
	const resolved = branchForOutlet(outletId);
	if (!resolved) throw new WebOrderError(404, 'Outlet tidak dikenal');
	const branch = branchContext(resolved);
	const db = getD1Database(platform?.env, branch);
	const { mode } = await loadBranchStockPolicy(platform, branch);
	const { results } = await db
		.prepare(
			`SELECT p.id, k.nama AS kategori, p.nama, p.harga, p.harga_jumbo, p.stok, p.lacak_stok, p.gambar,
			    (SELECT json_group_array(json_object('id', t.id, 'name', t.nama, 'price', t.harga))
			       FROM tambahan t
			      WHERE t.cabang_id = p.cabang_id AND t.is_active = 1 AND t.harga >= 0
			        AND t.id IN (
			          SELECT CAST(value AS TEXT)
			          FROM json_each(CASE WHEN json_valid(p.ekstra_ids) THEN p.ekstra_ids ELSE '[]' END)
			          WHERE typeof(key) = 'integer' AND type IN ('integer', 'text')
			        )
			    ) AS extras
			 FROM produk p LEFT JOIN kategori k ON k.id = p.kategori_id AND k.cabang_id = p.cabang_id AND k.is_active = 1
			 WHERE p.cabang_id = ? AND p.is_active = 1 ORDER BY p.nama, p.id`
		)
		.bind(branch)
		.all<ProductRow>();
	const items = (results ?? [])
		.filter((row) => Number(row.harga) > 0)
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
			const availableQty =
				mode === 'tracked' && Number(row.lacak_stok) === 1
					? Math.max(0, Math.floor(row.stok ?? 0))
					: undefined;
			return {
				...(availableQty !== undefined ? { availableQty } : {}),
				...(imageKey ? { imageKey } : {}),
				...(addOns.length ? { addOns } : {}),
				id: row.id,
				category: row.kategori ?? null,
				name: row.nama,
				price: Math.round(Number(row.harga)),
				jumboPrice: Number(row.harga_jumbo) > 0 ? Math.round(Number(row.harga_jumbo)) : null,
				// Produk yang stoknya dilacak dan habis dianggap tidak tersedia; lainnya tersedia.
				// Aturan ini berlaku saat cabang menggunakan pengelolaan stok.
				available: availableQty === undefined || availableQty > 0
			};
		});
	return { outletId, items };
}
