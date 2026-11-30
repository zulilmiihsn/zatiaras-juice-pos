import { CheckoutDomainError } from './utils';
import type {
	NormalizedItemInput,
	ComputedTransactionItem,
	AddOnRow,
	ProductRow,
	RecipeRow,
	StockDeductions,
	IngredientDeductions,
	InventoryApplication
} from '$lib/server/checkout/types';
import {
	normalizeMoney,
	normalizeCost,
	roundMoney,
	sanitizeShortText,
	ITEM_OPTION_LIMITS
} from '$lib/server/checkout/utils';

interface ComputeItemParams {
	input: NormalizedItemInput;
	addOnsById: Map<string, AddOnRow>;
	productsById: Map<string, ProductRow>;
	recipesByProduct: Map<string, RecipeRow[]>;
	stockTrackingAvailable: boolean;
	ingredientTrackingAvailable: boolean;
	inventoryApplication: InventoryApplication;
	stockDeductions: StockDeductions;
	ingredientDeductions: IngredientDeductions;
	bukuKasId: string;
	transactionId: string;
}

export function selectRecipe<T extends { porsi?: string | null }>(all: T[], jumbo: boolean): T[] {
	const requested = jumbo ? 'jumbo' : 'reguler';
	const exact = all.filter((row) => (row.porsi || 'reguler').toLowerCase() === requested);
	if (exact.length) return exact;
	const regular = jumbo
		? all.filter((row) => (row.porsi || 'reguler').toLowerCase() === 'reguler')
		: [];
	return regular.length ? regular : all;
}

/**
 * Serialize JSON array within maxLength while always returning syntactically valid JSON
 * (never slicing mid-string).
 */
function serializeBoundedArrayJson(items: unknown[], maxLength: number): string {
	const full = JSON.stringify(items);
	if (full.length <= maxLength) return full;
	const kept: unknown[] = [];
	for (const item of items) {
		const candidate = JSON.stringify([...kept, item]);
		if (candidate.length > maxLength) break;
		kept.push(item);
	}
	return JSON.stringify(kept);
}

/**
 * Serialize HPP snapshot object within maxLength while keeping valid JSON.
 */
function serializeBoundedHppSnapshot(
	payload: {
		product_id: string | null;
		product_name: string;
		porsi: 'jumbo' | 'reguler';
		jumlah: number;
		hpp_per_item: number;
		nominal_hpp: number;
		ingredients: Array<{
			bahan_id: string;
			nama: string;
			satuan: string;
			jumlah_per_item: number;
			biaya_per_satuan: number;
		}>;
	},
	maxLength: number
): string {
	const full = JSON.stringify(payload);
	if (full.length <= maxLength) return full;
	const keptIngredients: typeof payload.ingredients = [];
	for (const ingredient of payload.ingredients) {
		const candidate = JSON.stringify({
			...payload,
			ingredients: [...keptIngredients, ingredient],
			truncated: true
		});
		if (candidate.length > maxLength) break;
		keptIngredients.push(ingredient);
	}
	const bounded = JSON.stringify({
		...payload,
		ingredients: keptIngredients,
		truncated: true
	});
	if (bounded.length <= maxLength) return bounded;
	return JSON.stringify({
		product_id: payload.product_id,
		porsi: payload.porsi,
		jumlah: payload.jumlah,
		hpp_per_item: payload.hpp_per_item,
		nominal_hpp: payload.nominal_hpp,
		ingredients: [],
		truncated: true
	});
}

export function computeItemFinancials(params: ComputeItemParams): ComputedTransactionItem {
	const {
		input,
		addOnsById,
		productsById,
		recipesByProduct,
		stockTrackingAvailable,
		ingredientTrackingAvailable,
		inventoryApplication,
		stockDeductions,
		ingredientDeductions,
		bukuKasId,
		transactionId
	} = params;

	const { source: item, productId, jumlah } = input;
	const addOns = input.pricingSnapshot?.addOns ?? input.addOnIds.map((id) => addOnsById.get(id)!);
	const addOnTotal = addOns.reduce((sum, addOn) => sum + normalizeMoney(addOn.harga), 0);
	const addOnSnapshot = addOns.map((addOn) => ({
		id: String(addOn.id),
		nama: addOn.nama,
		harga: normalizeMoney(addOn.harga)
	}));
	const gula = sanitizeShortText(item.gula, ITEM_OPTION_LIMITS.gula);
	const es = sanitizeShortText(item.es, ITEM_OPTION_LIMITS.es);
	const catatan = sanitizeShortText(item.catatan, ITEM_OPTION_LIMITS.catatan);

	let productName: string;
	let productPrice: number;
	let isJumbo = false;
	let hppAmount = 0;
	let hasTrackedHpp = false;
	const hppIngredients: Array<{
		bahan_id: string;
		nama: string;
		satuan: string;
		jumlah_per_item: number;
		biaya_per_satuan: number;
	}> = [];

	if (productId) {
		const product = productsById.get(productId)!;
		isJumbo = (item.porsi || '').toLowerCase() === 'jumbo';
		const defaultPrice = isJumbo ? (product.harga_jumbo ?? product.harga) : product.harga;
		const rawName = input.pricingSnapshot?.product_name ?? product.nama;
		const cleanBaseName = rawName.replace(/\s*\((?:Jumbo|Reguler)\)/gi, '').trim();
		productName = isJumbo ? `${cleanBaseName} (Jumbo)` : cleanBaseName;
		productPrice = normalizeMoney(input.pricingSnapshot?.product_price ?? defaultPrice);
		if (
			inventoryApplication === 'apply' &&
			stockTrackingAvailable &&
			(product.lacak_stok === true || product.lacak_stok === 1)
		) {
			const current = stockDeductions.get(productId) || { nama: productName, jumlah: 0 };
			current.jumlah += jumlah;
			stockDeductions.set(productId, current);
		}
		if (
			ingredientTrackingAvailable &&
			(product.lacak_bahan === true || product.lacak_bahan === 1)
		) {
			const allRecipes = recipesByProduct.get(productId) || [];
			const recipe = selectRecipe(allRecipes, isJumbo);
			if (!recipe.length) {
				throw new CheckoutDomainError(409, `Resep bahan belum diatur untuk ${productName}`);
			}
			hasTrackedHpp = true;
			for (const ingredient of recipe) {
				const deductionQty = Number(
					ingredient.jumlah_dasar_per_item ?? ingredient.jumlah_per_item ?? 0
				);
				hppIngredients.push({
					bahan_id: ingredient.bahan_id,
					nama: ingredient.bahan_name,
					satuan: ingredient.satuan,
					jumlah_per_item: normalizeCost(deductionQty),
					biaya_per_satuan: normalizeCost(ingredient.biaya_per_satuan)
				});
			}
			const hppPerItem = hppIngredients.reduce(
				(sum, ingredient) => sum + ingredient.jumlah_per_item * ingredient.biaya_per_satuan,
				0
			);
			hppAmount = roundMoney(hppPerItem * jumlah);
			for (const ingredient of inventoryApplication === 'apply' ? recipe : []) {
				const current = ingredientDeductions.get(ingredient.bahan_id) || {
					nama: ingredient.bahan_name,
					satuan: ingredient.satuan,
					jumlah: 0,
					products: []
				};
				const deductionQty = Number(
					ingredient.jumlah_dasar_per_item ?? ingredient.jumlah_per_item ?? 0
				);
				current.jumlah += deductionQty * jumlah;
				if (!current.products.includes(productName)) current.products.push(productName);
				ingredientDeductions.set(ingredient.bahan_id, current);
			}
		}
	} else {
		productName = sanitizeShortText(item.nama_kustom, 80) ?? 'Item Custom';
		productPrice = normalizeMoney(item.custom_price);
		if (productPrice <= 0) throw new CheckoutDomainError(400, 'Harga custom item tidak valid');
	}

	// Pengurangan stok bahan & perhitungan HPP untuk topping/ekstra
	if (ingredientTrackingAvailable && addOns.length > 0) {
		for (const addOn of addOns) {
			const row = addOnsById.get(String(addOn.id));
			const rawDeductionQty = Number(row?.jumlah_dasar_per_item ?? row?.jumlah_bahan ?? 0);
			if (row?.bahan_id && Number.isFinite(rawDeductionQty) && rawDeductionQty > 0) {
				const deductionQty = normalizeCost(rawDeductionQty);
				const unitCost = Math.max(0, normalizeCost(row.bahan_biaya_per_satuan || 0));
				const addOnHpp = roundMoney(deductionQty * unitCost * jumlah);
				hppAmount = roundMoney(hppAmount + addOnHpp);
				hasTrackedHpp = true;
				hppIngredients.push({
					bahan_id: String(row.bahan_id),
					nama: `+ ${row.bahan_nama || row.nama}`,
					satuan: row.bahan_satuan || row.satuan_resep || 'gram',
					jumlah_per_item: deductionQty,
					biaya_per_satuan: unitCost
				});

				if (inventoryApplication === 'apply') {
					const current = ingredientDeductions.get(String(row.bahan_id)) || {
						nama: row.bahan_nama || row.nama,
						satuan: row.bahan_satuan || row.satuan_resep || 'gram',
						jumlah: 0,
						products: []
					};
					current.jumlah += deductionQty * jumlah;
					const label = `+ ${row.nama}`;
					if (!current.products.includes(label)) current.products.push(label);
					ingredientDeductions.set(String(row.bahan_id), current);
				}
			}
		}
	}

	const hppSnapshot = hasTrackedHpp
		? serializeBoundedHppSnapshot(
				{
					product_id: productId,
					product_name: productName,
					porsi: isJumbo ? 'jumbo' : 'reguler',
					jumlah,
					hpp_per_item: jumlah > 0 ? roundMoney(hppAmount / jumlah) : 0,
					nominal_hpp: hppAmount,
					ingredients: hppIngredients
				},
				4096
			)
		: null;

	const unitPrice = productPrice + addOnTotal;
	return {
		id: crypto.randomUUID(),
		buku_kas_id: bukuKasId,
		produk_id: productId,
		nama_kustom: productId ? null : productName,
		jumlah,
		nominal: unitPrice * jumlah,
		harga: unitPrice,
		product_name: productName,
		harga_dasar: productPrice,
		total_tambahan: addOnTotal,
		snapshot_tambahan: addOnSnapshot.length ? serializeBoundedArrayJson(addOnSnapshot, 2048) : null,
		gula,
		es,
		catatan,
		snapshot_hpp: hppSnapshot,
		nominal_hpp: hppAmount,
		transaction_id: transactionId
	};
}
