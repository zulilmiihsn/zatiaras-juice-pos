import type { CartAddOn, CartItem, CartProduct } from '../types/cart.js';

/**
 * Identitas kanonik item keranjang. Mencakup product ID, porsi
 * (default reguler), sorted add-on IDs, gula, es, catatan ternormalisasi.
 * Encoding tuple JSON agar tidak ambigu. Kuantitas BUKAN identitas.
 */
function normalizeCartNote(note: unknown): string {
	return String(note ?? '')
		.replace(/\s+/g, ' ')
		.trim()
		.toLowerCase();
}

export function buildCartItemKey(input: {
	productId: string | number;
	porsi?: string | null;
	addOnIds?: Array<string | number>;
	gula?: string | null;
	es?: string | null;
	catatan?: string | null;
}): string {
	const addOns = [...(input.addOnIds ?? [])].map(String).sort();
	return JSON.stringify([
		String(input.productId),
		String(input.porsi || 'reguler').toLowerCase(),
		addOns,
		String(input.gula ?? ''),
		String(input.es ?? ''),
		normalizeCartNote(input.catatan)
	]);
}

/** Pemetaan kanonik `CartItem` ke kunci identitas keranjang (dipakai bersama oleh posCart dan bayarState). */
export function getCartItemKey(
	item: Pick<CartItem, 'product' | 'porsi' | 'addOns' | 'gula' | 'es' | 'catatan'>
): string {
	return buildCartItemKey({
		productId: item.product.id,
		porsi: item.porsi || 'reguler',
		addOnIds: (item.addOns || []).map((addOn) => addOn.id),
		gula: item.gula,
		es: item.es,
		catatan: item.catatan
	});
}

function isValidEntityId(value: unknown): value is string | number {
	return (
		(typeof value === 'string' && value.trim().length > 0) ||
		(typeof value === 'number' && Number.isFinite(value))
	);
}

function isNonNegativeNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Normalisasi dan validasi draf keranjang dari localStorage (array warisan v1 maupun envelope v2).
 * Draf lama tanpa `jumlah` tetap dipertahankan sebagai 1 item agar kompatibel;
 * item dengan `jumlah` korup (<=0, desimal, NaN, bukan angka) atau produk rusak dibuang.
 */
export function normalizeStoredCartItems(raw: unknown): CartItem[] {
	const source = Array.isArray(raw)
		? raw
		: raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown }).items)
			? (raw as { items: unknown[] }).items
			: null;
	if (!source) return [];

	const normalized: CartItem[] = [];
	for (const entry of source) {
		if (!entry || typeof entry !== 'object') continue;
		const record = entry as Record<string, unknown>;
		const rawProduct = record.product;
		if (!rawProduct || typeof rawProduct !== 'object') continue;
		const product = rawProduct as Record<string, unknown>;
		if (!isValidEntityId(product.id) || !isNonNegativeNumber(product.harga)) {
			continue;
		}
		if (product.nama !== undefined && product.nama !== null && typeof product.nama !== 'string') {
			continue;
		}
		if (
			product.harga_jumbo !== undefined &&
			product.harga_jumbo !== null &&
			!isNonNegativeNumber(product.harga_jumbo)
		) {
			continue;
		}

		let jumlah: number;
		if (record.jumlah === undefined || record.jumlah === null) {
			jumlah = 1;
		} else if (
			typeof record.jumlah === 'number' &&
			Number.isInteger(record.jumlah) &&
			record.jumlah >= 1
		) {
			jumlah = record.jumlah;
		} else {
			continue;
		}

		let addOns: CartAddOn[] = [];
		if (record.addOns !== undefined && record.addOns !== null) {
			if (!Array.isArray(record.addOns)) continue;
			addOns = record.addOns
				.filter((rawAddOn): rawAddOn is CartAddOn => {
					if (!rawAddOn || typeof rawAddOn !== 'object') return false;
					const addOn = rawAddOn as Record<string, unknown>;
					return (
						isValidEntityId(addOn.id) &&
						isNonNegativeNumber(addOn.harga) &&
						(addOn.nama === undefined || addOn.nama === null || typeof addOn.nama === 'string')
					);
				})
				.map((addOn) => ({
					...addOn,
					nama: typeof addOn.nama === 'string' ? addOn.nama : ''
				}));
		}

		const normalizedProduct: CartProduct = {
			...(product as unknown as CartProduct),
			nama: typeof product.nama === 'string' ? product.nama : '',
			tipe: typeof product.tipe === 'string' ? (product.tipe as CartProduct['tipe']) : 'minuman'
		};

		normalized.push({
			product: normalizedProduct,
			jumlah,
			addOns,
			...(record.porsi === 'jumbo' || record.porsi === 'reguler' ? { porsi: record.porsi } : {}),
			gula: typeof record.gula === 'string' ? record.gula : '',
			es: typeof record.es === 'string' ? record.es : '',
			catatan: typeof record.catatan === 'string' ? record.catatan : ''
		});
	}
	return normalized;
}
