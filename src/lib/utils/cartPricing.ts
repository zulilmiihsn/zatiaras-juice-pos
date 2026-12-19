export interface CartTotalItem {
	product?: {
		harga?: number | null;
		harga_jumbo?: number | null;
	} | null;
	jumlah?: number | null;
	porsi?: 'reguler' | 'jumbo' | string;
	addOns?: ReadonlyArray<{ harga?: number | null }> | null;
}

export function isCustomCartItem(item: {
	product: { id: string | number; tipe?: string };
}): boolean {
	return item.product.tipe === 'custom' || String(item.product.id).startsWith('custom-');
}

/** Display totals before a quote or a committed receipt takes precedence. */
export function calculateCartTotal(cart: readonly CartTotalItem[]) {
	let items = 0;
	let total = 0;
	for (const item of cart) {
		const qty =
			item.jumlah === undefined || item.jumlah === null
				? 1
				: typeof item.jumlah === 'number' && Number.isFinite(item.jumlah) && item.jumlah > 0
					? item.jumlah
					: 0;
		const harga = item.product?.harga ?? 0;
		const base = item.porsi === 'jumbo' ? (item.product?.harga_jumbo ?? harga) : harga;
		const extras = (item.addOns ?? []).reduce((sum, extra) => sum + (extra.harga ?? 0), 0);
		total += (base + extras) * qty;
		items += qty;
	}
	return { items, total };
}
