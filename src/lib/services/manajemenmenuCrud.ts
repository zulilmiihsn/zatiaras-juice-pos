import { selectedBranch } from '$lib/stores/selectedBranch.svelte';
import { productService } from '$lib/services/productService';
import { transactionService } from '$lib/services/transactionService';
import type { AddOn, HppSettings, Ingredient, ProductRecipe } from '$lib/types/product';
import { fetchWithCsrfRetry } from '$lib/utils/csrf';
import { calculateEffectiveUnitCost } from '$lib/utils/ingredientCost';

export interface HppParsedItem {
	nama: string;
	satuan: string;
	purchase_qty: number;
	purchase_cost: number;
	biaya_per_satuan: number;
}

export function createMenuCrud() {
	return {
		load: () => productService.getProducts(),
		loadRecipes: async (productId: string | number): Promise<ProductRecipe[]> => {
			const branch = selectedBranch.value;
			const rows = await productService.getProductRecipes(productId);
			if (
				rows.some(
					(row) =>
						String(row.produk_id) !== String(productId) ||
						row.cabang_id !== branch ||
						typeof row.id !== 'string' ||
						!row.id.trim() ||
						typeof row.bahan_id !== 'string' ||
						!row.bahan_id.trim() ||
						!Number.isFinite(row.jumlah_per_item) ||
						Number(row.jumlah_per_item) <= 0 ||
						(row.porsi !== 'reguler' && row.porsi !== 'jumbo')
				)
			)
				throw new Error('Data resep tidak sesuai menu atau cabang.');
			return rows as unknown as ProductRecipe[];
		},
		save: (payload: Record<string, unknown>, id?: string | number | null) =>
			id
				? transactionService.updateRows('produk', payload, { id: String(id) })
				: transactionService.insertRows('produk', payload),
		async saveRecipes(
			productId: string | number,
			items: Array<{
				bahan_id: string | number;
				porsi?: 'reguler' | 'jumbo' | string;
				jumlah_per_item: string | number;
				satuan_resep?: string;
				jumlah_dasar_per_item?: number;
			}>,
			enabled: boolean
		) {
			const response = await fetchWithCsrfRetry(
				`/api/resep-produk?produk_id=${encodeURIComponent(String(productId))}`,
				{
					method: 'PUT',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						payload: enabled
							? items.map((item) => ({
									produk_id: String(productId),
									bahan_id: String(item.bahan_id),
									porsi: item.porsi || 'reguler',
									jumlah_per_item: Number(item.jumlah_per_item || 0),
									satuan_resep: item.satuan_resep || null,
									jumlah_dasar_per_item: Number(
										item.jumlah_dasar_per_item ?? item.jumlah_per_item ?? 0
									)
								}))
							: []
					})
				}
			);
			if (!response.ok) throw new Error(`Gagal menyimpan resep: HTTP ${response.status}`);
		},
		setAvailable: (id: string | number, available: boolean) =>
			transactionService.updateRows('produk', { is_active: available }, { id: String(id) }),
		remove: (id: string | number) => transactionService.deleteRows('produk', { id: String(id) }),
		updateCategories: (ids: Array<string | number>, kategoriId: string | number | null) =>
			transactionService.updateRows(
				'produk',
				{ kategori_id: kategoriId },
				{ ids: ids.map(String).join(',') }
			),
		updateCategory: (id: string | number, kategoriId: string | number | null) =>
			transactionService.updateRows('produk', { kategori_id: kategoriId }, { id: String(id) })
	};
}

export function createKategoriCrud() {
	return {
		load: () => productService.getCategories(),
		save: (name: string, id?: string | number | null) =>
			id
				? transactionService.updateRows('kategori', { nama: name }, { id: String(id) })
				: transactionService.insertRows('kategori', { nama: name }),
		remove: (id: string | number) => transactionService.deleteRows('kategori', { id: String(id) })
	};
}

export function createEkstraCrud() {
	return {
		load: async (): Promise<Array<AddOn & { harga: number }>> =>
			(await productService.getAddOns()).map((item) => ({ ...item, harga: item.harga })),
		save: (payload: Record<string, unknown>, id?: string | number | null) =>
			id
				? transactionService.updateRows('tambahan', payload, { id: String(id) })
				: transactionService.insertRows('tambahan', payload),
		remove: (id: string | number) => transactionService.deleteRows('tambahan', { id: String(id) })
	};
}

export function createBahanCrud() {
	return {
		load: async (): Promise<Ingredient[]> =>
			(await productService.getIngredients(true)) as unknown as Ingredient[],
		save: (payload: Record<string, unknown>, id?: string | number | null) =>
			id
				? transactionService.updateRows('bahan', payload, { id: String(id) })
				: transactionService.insertRows('bahan', payload),
		mutate: (id: string | number, delta: number, catatan: string) =>
			transactionService.insertRows('bahan_mutasi', {
				bahan_id: String(id),
				delta_jumlah: delta,
				source: 'manual',
				catatan
			}),
		remove: (id: string | number) => transactionService.deleteRows('bahan', { id: String(id) })
	};
}

export function createHppState() {
	return {
		loadSettings: async (): Promise<HppSettings | null> =>
			(await productService.getHppSettings()) as unknown as HppSettings | null,
		loadRecipes: async (): Promise<ProductRecipe[]> =>
			(await productService.getProductRecipes()) as unknown as ProductRecipe[],
		saveSettings: (payload: Record<string, unknown>, id?: string | number | null) =>
			id
				? transactionService.updateRows('hpp_settings', payload, { id: '1' })
				: transactionService.insertRows('hpp_settings', payload),
		async parsePurchase(text: string): Promise<HppParsedItem[]> {
			const response = await fetchWithCsrfRetry('/api/hpp/parse', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ text })
			});
			const data = await response.json();
			if (!response.ok) throw new Error(data?.message || 'Gagal parse belanja');
			return data.items || [];
		},
		async savePurchasedItem(item: HppParsedItem, existing?: Ingredient) {
			// Satu perintah kulakan atomik: mutasi + HPP satu batch.
			// qty parse dianggap satuan dasar (cermin perilaku lama): kirim dalam
			// satuan dasar bahan agar konversi server identitas.
			if (existing) {
				const res = await fetchWithCsrfRetry('/api/bahan/purchase', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						payload: {
							bahan_id: String(existing.id),
							arah: 'tambah',
							jumlah: item.purchase_qty,
							satuan: (existing as unknown as { satuan?: string }).satuan || item.satuan || 'gram',
							catatan: `Belanja Rp ${Math.round(Number(item.purchase_cost || 0)).toLocaleString('id-ID')}`,
							operation_key: crypto.randomUUID(),
							kas: null,
							update_hpp: false,
							hpp: { jumlah_beli: item.purchase_qty, biaya_beli: item.purchase_cost }
						}
					})
				});
				const data = await res.json();
				if (!res.ok) throw new Error(data?.message || 'Gagal menyimpan bahan HPP');
				return;
			}
			const inserted = await transactionService.insertRows('bahan', {
				nama: item.nama,
				satuan: item.satuan,
				stok_saat_ini: 0,
				ambang_stok: 0,
				yield_persen: 100,
				jumlah_beli_terakhir: item.purchase_qty,
				biaya_beli_terakhir: item.purchase_cost,
				biaya_per_satuan: calculateEffectiveUnitCost(item.purchase_cost, item.purchase_qty)
			});
			const bahanId = inserted.data?.[0]?.id;
			if (typeof bahanId !== 'string' && typeof bahanId !== 'number') {
				throw new Error('Bahan baru tersimpan tanpa ID yang valid');
			}
			const res = await fetchWithCsrfRetry('/api/bahan/purchase', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					payload: {
						bahan_id: String(bahanId),
						arah: 'tambah',
						jumlah: item.purchase_qty,
						satuan: item.satuan || 'gram',
						catatan: `Belanja Rp ${Math.round(Number(item.purchase_cost || 0)).toLocaleString('id-ID')}`,
						operation_key: crypto.randomUUID(),
						kas: null,
						update_hpp: false,
						hpp: null
					}
				})
			});
			const data = await res.json();
			if (!res.ok) throw new Error(data?.message || 'Gagal menyimpan mutasi bahan HPP');
		}
	};
}
