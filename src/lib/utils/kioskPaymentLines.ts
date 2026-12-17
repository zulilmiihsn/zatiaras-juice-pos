import type { KioskPosSession } from '$lib/services/kioskPosSession';
import type { CartItem } from '$lib/types/cart';
import { formatRupiah } from './currency';
import { parseKioskSaleLines } from './kioskSaleInput';
import { roundMoney } from './money';

function checkPrice(label: string, draft: number | null | undefined, current: number) {
	if (draft === current) return;
	if (draft == null) throw new Error(`Harga ${label} belum tersedia di keranjang.`);
	throw new Error(
		`Harga ${label} berubah dari Rp${formatRupiah(draft)} menjadi Rp${formatRupiah(current)}.`
	);
}

/** A restored draft is not a quote. Check each selection, even if price changes cancel out. */
export function kioskPaymentLines(
	cart: readonly CartItem[],
	products: KioskPosSession['products']
) {
	const lines = cart.map((item) => {
		const isCustom =
			item.product.tipe === 'custom' || String(item.product.id).startsWith('custom-');
		if (isCustom) {
			const customName = (item.product.nama || '').trim();
			const unitPrice = roundMoney(item.product.harga);
			if (!customName || unitPrice <= 0)
				throw new Error('Nama atau harga item kustom tidak valid.');
			return {
				customName,
				qty: item.jumlah,
				unitPrice,
				portion: 'reguler' as const,
				addOnIds: [],
				catatan: item.catatan
			};
		}
		const product = products.find((row) => row.id === String(item.product.id));
		const portion = item.porsi ?? 'reguler';
		const base = portion === 'jumbo' ? product?.hargaJumbo : product?.harga;
		const label = `${item.product.nama || 'Produk'} (${portion})`;
		if (!product || !base) throw new Error(`${label} tidak tersedia di menu saat ini.`);
		checkPrice(label, portion === 'jumbo' ? item.product.harga_jumbo : item.product.harga, base);

		const extras = item.addOns.map((draft) => {
			const extra = product.addOns.find((row) => row.id === String(draft.id));
			if (!extra) throw new Error(`Tambahan ${draft.nama} tidak tersedia untuk ${label}.`);
			checkPrice(`tambahan ${extra.nama} untuk ${label}`, draft.harga, extra.harga);
			return extra;
		});
		return {
			productId: product.id,
			qty: item.jumlah,
			unitPrice: roundMoney(base + extras.reduce((sum, extra) => sum + extra.harga, 0)),
			portion,
			addOnIds: extras.map((extra) => extra.id),
			gula: item.gula,
			es: item.es,
			catatan: item.catatan
		};
	});
	return parseKioskSaleLines(lines);
}
