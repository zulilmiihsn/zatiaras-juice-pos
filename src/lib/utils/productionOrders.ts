import { roundMoney } from '$lib/utils/money';
import type { KioskPendingSale, KioskSaleIntent } from '$lib/services/kioskSaleOutbox';
import type { KioskPosSession } from '$lib/services/kioskPosSession';
import type { UiOrder, UiOrderItem } from './orderQueueLocal';
import { parseKioskSale } from './kioskSaleInput';

type Products = KioskPosSession['products'];
export function kioskItemNames(sale: KioskSaleIntent, products: Products) {
	return sale.lines.map((line) => {
		if (line.customName) return { name: line.customName, extras: [] };
		const product = products.find((row) => row.id === line.productId);
		return {
			name: product?.nama || 'Produk ' + (line.productId ?? ''),
			extras: line.addOnIds.map(
				(id) => product?.addOns.find((row) => row.id === id)?.nama || 'Tambahan ' + id
			)
		};
	});
}

/** Older receipts can lack a portion. Never infer a size from a price or the current catalog. */
export function productionItemName(name: string, portion: string | null | undefined) {
	if (portion !== 'jumbo' && portion !== 'reguler') return name;
	const base = name.replace(/\s*\((?:Reguler|Jumbo)\)\s*$/i, '');
	return base + (portion === 'jumbo' ? ' (Jumbo)' : ' (Reguler)');
}

/** Read the original outbox without creating a second payable transaction. */
export function kioskLocalCards(rows: KioskPendingSale[], products: Products = []): UiOrder[] {
	return rows.flatMap((entry): UiOrder[] => {
		if (
			!entry ||
			entry.review != null ||
			!Number.isSafeInteger(entry.queuedAt) ||
			entry.queuedAt <= 0 ||
			entry.queuedAt > 8640000000000000
		)
			return [];
		const sale = entry.sale;
		try {
			parseKioskSale(sale);
		} catch {
			// Invalid or unconfirmed payment rows must never be sent to the bar.
			return [];
		}
		const names = entry.itemNames ?? kioskItemNames(sale, products);
		const items: UiOrderItem[] = sale.lines.map((line, index) => ({
			nama: line.customName
				? names[index]?.name || line.customName
				: productionItemName(names[index]?.name || line.productId || 'Produk', line.portion),
			jumlah: line.qty,
			gula: line.gula ?? null,
			es: line.es ?? null,
			catatan: line.catatan ?? null,
			tambahan: line.addOnIds.map((id, i) => ({ nama: names[index]?.extras?.[i] || id }))
		}));
		const key = 'kiosk:' + sale.id;
		return [
			{
				idempotency_key: key,
				transaction_id: key,
				buku_kas_id: null,
				nomor_harian: null,
				nominal: roundMoney(sale.lines.reduce((sum, line) => sum + line.qty * line.unitPrice, 0)),
				waktu: new Date(entry.queuedAt).toISOString(),
				nama_pelanggan: sale.customerName || null,
				preparation_state: 'processing',
				preparation_revision: 0,
				preparation_completed_at: null,
				items,
				unsynced: true,
				production: 'device'
			}
		];
	});
}

export interface ProductionOrder {
	key: string;
	sequence: number;
	number: number;
	customer: string | null;
	time: string;
	completed: string | null;
	items: UiOrderItem[];
}
export interface ProductionPage {
	orders: ProductionOrder[];
	before: number | null;
}

export function coordinatorCard(order: ProductionOrder): UiOrder {
	return {
		idempotency_key: order.key,
		transaction_id: order.key,
		buku_kas_id: null,
		nomor_harian: order.number,
		nominal: null,
		nama_pelanggan: order.customer,
		waktu: order.time,
		preparation_state: order.completed ? 'done' : 'processing',
		preparation_revision: 0,
		preparation_completed_at: order.completed,
		items: order.items,
		unsynced: false,
		production: 'coordinator',
		sequence: order.sequence
	};
}
