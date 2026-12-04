import type { CartItem } from '$lib/types/cart';

type PricedItem = Pick<CartItem, 'jumlah' | 'porsi'> & {
	product: Pick<CartItem['product'], 'harga' | 'harga_jumbo'>;
	addOns: ReadonlyArray<{ harga: number }>;
};

/** Display totals before a quote or a committed receipt takes precedence. */
export function calculateCartTotal(cart: readonly PricedItem[]) {
	let items = 0;
	let total = 0;
	for (const item of cart) {
		const { harga, harga_jumbo } = item.product;
		const base = item.porsi === 'jumbo' ? (harga_jumbo ?? harga) : harga;
		const extras = (item.addOns ?? []).reduce((sum, extra) => sum + extra.harga, 0);
		total += (base + extras) * item.jumlah;
		items += item.jumlah;
	}
	return { items, total };
}
