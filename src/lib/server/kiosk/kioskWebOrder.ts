import { dropHold } from './webStockHolds';
import type { DurableObjectStorage } from '@cloudflare/workers-types';
import { isPosCatalogSnapshot } from '$lib/types/posCatalog';
import { parseKioskSaleLines } from '$lib/utils/kioskSaleInput';
import type { BranchContext } from '../branchResolver';
import {
	coordinatedWebSaleId,
	recordCoordinatedSale,
	rejectedWebSaleKey,
	type CoordinatedSaleRecord
} from '../checkout/coordinatedSale';
import { DomainError } from '../domainError';
import { parseWebAddOns, WEB_ORDER_ID } from '../webOrders/client';
import type { WebOrderAddOn, WebSaleReceipt } from '../webOrders/types';
import { KIOSK_CATALOG_KEY, readKioskCatalog } from './kioskCatalog';
import { requestKioskOwner } from './kioskOwnerClient';

// Private DO binding only. The POS route supplies the authenticated actor and trusted web order.
export const KIOSK_WEB_ORDER = '/web-order/command';

type WebOrderResult =
	| { status: 'waiting' | 'rejected' }
	| { status: 'recorded' | 'replayed'; orderNumber: number; sale: WebSaleReceipt };

type WebOrderCommand =
	| { action: 'inspect' | 'reject' | 'cancelled'; orderId: string }
	| {
			action: 'accept';
			expiresAt?: number;
			orderId: string;
			actorId: string;
			total: number;
			customerName: string;
			lines: Array<ReturnType<typeof parseKioskSaleLines>[number] & { addOns?: WebOrderAddOn[] }>;
	  };

export async function requestKioskWebOrder(
	platform: App.Platform | undefined,
	branch: BranchContext,
	command: WebOrderCommand
) {
	const result = await requestKioskOwner<WebOrderResult>(
		platform,
		branch,
		KIOSK_WEB_ORDER,
		command,
		'Status pesanan web belum terkonfirmasi. Periksa antrean atau ulangi pesanan yang sama.'
	);
	if (result?.status === 'waiting' || result?.status === 'rejected') return result;
	if (
		(result?.status === 'recorded' || result?.status === 'replayed') &&
		Number.isSafeInteger(result.orderNumber) &&
		result.orderNumber > 0
	)
		return result;
	throw new DomainError(503, 'Status pesanan web belum terkonfirmasi');
}

export async function handleKioskWebOrder(
	storage: Pick<DurableObjectStorage, 'get' | 'transaction'>,
	platform: App.Platform,
	branch: BranchContext,
	input: unknown,
	now: number,
	alarmAt?: number
): Promise<WebOrderResult> {
	const command = input as Partial<
		Omit<Extract<WebOrderCommand, { action: 'accept' }>, 'action'>
	> & {
		action?: unknown;
	};
	if (!command || typeof command.orderId !== 'string' || !WEB_ORDER_ID.test(command.orderId))
		throw new DomainError(400, 'Kode pesanan web tidak valid');
	const orderId = command.orderId;
	const id = coordinatedWebSaleId(orderId);
	const saleKey = `sale:request:${id}`;
	const rejectionKey = rejectedWebSaleKey(id);
	const replay = (saved: CoordinatedSaleRecord): WebOrderResult => ({
		status: 'replayed',
		orderNumber: saved.orderNumber,
		sale: { committedAt: Date.parse(saved.receipt.committed_at), total: saved.receipt.total_amount }
	});

	if (
		command.action === 'inspect' ||
		command.action === 'reject' ||
		command.action === 'cancelled'
	) {
		return storage.transaction(async (tx) => {
			const saved = await tx.get<CoordinatedSaleRecord>(saleKey);
			if (saved) return replay(saved);
			if (command.action === 'reject') {
				await tx.put(rejectionKey, true);
			}
			const rejected = await tx.get(rejectionKey);
			// A lost cancellation response must not let cashiers spend a still-payable order.
			if (command.action === 'cancelled' && rejected) await dropHold(tx, orderId);
			return { status: rejected ? 'rejected' : 'waiting' };
		});
	}
	if (
		command.action !== 'accept' ||
		typeof command.actorId !== 'string' ||
		!command.actorId ||
		command.actorId.length > 128 ||
		typeof command.customerName !== 'string' ||
		!command.customerName ||
		command.customerName.length > 60 ||
		typeof command.total !== 'number' ||
		!Number.isSafeInteger(command.total) ||
		command.total <= 0
	)
		throw new DomainError(400, 'Data penerimaan pesanan web tidak valid');
	const saved = await storage.get<CoordinatedSaleRecord>(saleKey);
	if (saved) return replay(saved);
	if (
		command.expiresAt !== undefined &&
		(!Number.isSafeInteger(command.expiresAt) || command.expiresAt < now)
	)
		throw new DomainError(409, 'Waktu pembayaran pesanan sudah habis.');
	if (await storage.get(rejectionKey)) return { status: 'rejected' };
	const shift = await storage.get<{ id: string } | null>('shift:active');
	if (!shift) throw new DomainError(409, 'Buka shift kios sebelum menerima pesanan web');
	const snapshot = await storage.get(KIOSK_CATALOG_KEY);
	const products = readKioskCatalog(snapshot, branch, now);
	if (!products) throw new DomainError(409, 'Katalog kios belum tersedia');
	let lines: ReturnType<typeof parseKioskSaleLines>;
	try {
		lines = parseKioskSaleLines(command.lines);
	} catch (cause) {
		throw new DomainError(400, cause instanceof Error ? cause.message : 'Item pesanan tidak valid');
	}
	let total = 0;
	const items = lines.map((line, index) => {
		const product = products.find((entry) => entry.id === line.productId);
		const base = line.portion === 'jumbo' ? product?.hargaJumbo : product?.harga;
		if (!product || !base)
			throw new DomainError(409, 'Harga atau produk di kios berbeda dari pesanan web');
		const selected = parseWebAddOns(command.lines?.[index].addOns);
		if (!selected || selected.length !== line.addOnIds.length)
			throw new DomainError(400, 'Tambahan pesanan web tidak valid');
		const extras = selected.map(({ id, name, price }, i) => {
			const extra = product.addOns.find((entry) => entry.id === id);
			if (id !== line.addOnIds[i] || !extra || extra.nama !== name || extra.harga !== price)
				throw new DomainError(409, 'Tambahan di kios berbeda dari pesanan web');
			return extra;
		});
		const price = base + extras.reduce((sum, extra) => sum + extra.harga, 0);
		if (price !== line.unitPrice)
			throw new DomainError(409, 'Harga atau produk di kios berbeda dari pesanan web');
		total += price * line.qty;
		return {
			product_id: product.id,
			product_price_token: product.price_token,
			add_on_ids: extras.map((extra) => extra.id),
			add_on_price_tokens: extras.map((extra) => extra.price_token),
			porsi: line.portion,
			jumlah: line.qty,
			gula: line.gula,
			es: line.es,
			catatan: line.catatan
		};
	});
	if (total !== command.total) throw new DomainError(409, 'Total kios berbeda dari pesanan web');
	try {
		const result = await recordCoordinatedSale(
			storage,
			platform,
			branch,
			command.actorId,
			{
				id,
				shiftId: shift.id,
				payment: 'non-tunai',
				cash: total,
				customerName: command.customerName,
				items
			},
			now,
			isPosCatalogSnapshot(snapshot) ? snapshot.stock_policy?.epoch_token : undefined,
			alarmAt,
			'web'
		);
		return {
			status: result.status,
			orderNumber: result.orderNumber,
			sale: {
				committedAt: Date.parse(result.receipt.committed_at),
				total: result.receipt.total_amount
			}
		};
	} catch (cause) {
		// Two authorized cashiers may accept the same order concurrently. Only one commit wins.
		const committed = await storage.get<CoordinatedSaleRecord>(saleKey);
		if (committed) return replay(committed);
		throw cause;
	}
}
