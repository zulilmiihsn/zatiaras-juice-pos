import { coordinatedWebSaleId } from '../checkout/coordinatedSale';
import type { PosTransactionItemInput } from '../checkout/types';
import { ITEM_OPTION_LIMITS } from '../checkout/utils';
import { WebOrderError, type WebOrder } from './types';

export { branchForOutlet, outletForBranch } from '../branchResolver';

/** Kunci idempotency POS untuk satu pesanan web. Satu kode web = paling banyak satu penjualan. */
export function webKey(orderId: string): string {
	return `web-${orderId}`;
}

export function webKeys(orderId: string): [string, string] {
	return [webKey(orderId), `kiosk:${coordinatedWebSaleId(orderId)}`];
}

export function webOrderIdFromKey(key: string): string | null {
	return /^(?:web-|kiosk:web:)(ZT-[A-Z2-9]{6})$/.exec(key)?.[1] ?? null;
}

/** Nama menu dibandingkan tanpa beda huruf besar/kecil dan spasi ganda. */
export function productKey(name: string): string {
	return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

const LEVEL = { NORMAL: 'normal', LESS: 'less', NONE: 'no' } as const;
const NAMA_PELANGGAN_MAX = 60;

/** Nama di kartu antrean memuat kode web supaya kasir bisa mencocokkan dengan yang disebut pelanggan. */
export function customerLabel(order: WebOrder): string {
	const suffix = ` (${order.id})`;
	return `${order.name.trim().slice(0, NAMA_PELANGGAN_MAX - suffix.length)}${suffix}`;
}

type MappedCheckoutItem = PosTransactionItemInput & {
	product_id: string;
	unitPrice: number;
	add_on_ids: string[];
};

/**
 * Item checkout POS dari pesanan web. Menu yang tidak ditemukan (atau namanya ganda di POS)
 * dikembalikan di `missing`; pemanggil wajib menolak, bukan menebak produk.
 */
export function buildCheckoutItems(
	order: WebOrder,
	productIdByName?: ReadonlyMap<string, string | null>
): { items: MappedCheckoutItem[]; missing: string[] } {
	const missing: string[] = [];
	const items: MappedCheckoutItem[] = [];
	order.items.forEach((item, index) => {
		const label = item.name ?? item.menuItemId;
		const productId = item.posProductId ?? productIdByName?.get(productKey(label));
		if (!productId) {
			missing.push(label);
			return;
		}
		const pickup = index === 0 ? order.pickupNote?.trim() : undefined;
		const general = index === 0 ? order.note?.trim() : undefined;
		// Omit the optional pickup label first so a long note still fits on the ticket.
		let combined = [item.note, pickup && `Ambil: ${pickup}`, general].filter(Boolean).join(' · ');
		if (pickup && combined.length > ITEM_OPTION_LIMITS.catatan)
			combined = [item.note, pickup, general].filter(Boolean).join(' · ');
		if (item.note && combined.length > ITEM_OPTION_LIMITS.catatan)
			throw new WebOrderError(422, 'Catatan item dan pengambilan terlalu panjang untuk POS');
		items.push({
			product_id: productId,
			jumlah: item.qty,
			porsi: item.size === 'JUMBO' ? 'jumbo' : 'reguler',
			gula: LEVEL[item.sweet ?? 'NORMAL'],
			es: LEVEL[item.ice ?? 'NORMAL'],
			add_on_ids: item.addOns?.map(({ id }) => id) ?? [],
			catatan: combined.slice(0, ITEM_OPTION_LIMITS.catatan) || undefined,
			unitPrice: item.unitPrice
		});
	});
	return { items, missing };
}
