import { fetchWithCsrfRetry } from '$lib/utils/csrf';
import { decodeReceiptSnapshot } from '$lib/utils/receiptSnapshot';
import { parseApiError } from '$lib/utils/errorHandling';
import { roundMoney } from '$lib/utils/money';
import type { CartItem } from '$lib/types/cart';
import type { KioskPosSession } from './kioskPosSession';

interface Payment {
	id: string;
	shiftId: string;
	payment: 'tunai' | 'qris';
	cash: number;
	customerName: string;
	qrisConfirmed: boolean;
	lines: Array<{
		productId: string;
		qty: number;
		unitPrice: number;
		portion: 'reguler' | 'jumbo';
		addOnIds: string[];
		gula?: string;
		es?: string;
		catatan?: string;
	}>;
}

type CashierIdentity = Pick<KioskPosSession, 'branch' | 'userId'>;

function pendingKey(session: CashierIdentity) {
	return 'pos_kiosk_pending:' + JSON.stringify([session.branch, session.userId]);
}

export function readPendingKioskPayment(session: CashierIdentity): Payment | null {
	const raw = localStorage.getItem(pendingKey(session));
	return raw ? (JSON.parse(raw) as Payment) : null;
}

export async function payKiosk(
	session: KioskPosSession,
	cart: CartItem[],
	payment: 'tunai' | 'qris',
	cash: number,
	customerName: string,
	clearCart: () => void,
	retryOnly: boolean
) {
	const key = pendingKey(session);
	const submit = async () => {
		let sale = readPendingKioskPayment(session);
		const isRetry = sale !== null;
		if (!sale) {
			if (retryOnly) throw new Error('Tidak ada pembayaran yang perlu dikirim ulang.');
			if (!navigator.onLine) throw new Error('Sambungkan internet sebelum menerima pembayaran.');
			if (session.shiftStatus.state !== 'open') throw new Error('Toko belum buka.');
			sale = {
				id: crypto.randomUUID(),
				shiftId: session.shiftStatus.id,
				payment,
				cash: roundMoney(cash),
				customerName: customerName.trim(),
				qrisConfirmed: payment === 'qris',
				lines: cart.map((item) => ({
					productId: String(item.product.id),
					qty: item.jumlah,
					unitPrice: roundMoney(
						(item.porsi === 'jumbo' ? (item.product.harga_jumbo ?? 0) : item.product.harga) +
							item.addOns.reduce((sum, extra) => sum + extra.harga, 0)
					),
					portion: item.porsi ?? 'reguler',
					addOnIds: item.addOns.map((extra) => String(extra.id)),
					gula: item.gula,
					es: item.es,
					catatan: item.catatan
				}))
			};
			// Persist before the request; an interrupted response must reuse the same sale identity.
			localStorage.setItem(key, JSON.stringify(sale));
		}

		let response: Response;
		try {
			response = await fetchWithCsrfRetry('/api/pos/kiosk', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					expectedBranch: session.branch,
					expectedUserId: session.userId,
					sale
				}),
				signal: AbortSignal.timeout(15000)
			});
		} catch {
			throw new Error('Status pembayaran belum terkonfirmasi. Ulangi pembayaran yang sama.');
		}
		if (!response.ok) {
			// A validation or coordinator rejection did not record this payload.
			if (!isRetry && (response.status === 400 || response.status === 409))
				localStorage.removeItem(key);
			throw new Error(await parseApiError(response, 'Pembayaran belum terkonfirmasi.'));
		}
		const result = await response.json();
		const receipt = decodeReceiptSnapshot(result.receipt);
		if (!receipt || result.receiptId !== sale.id || !Number.isSafeInteger(result.orderNumber))
			throw new Error('Struk belum terkonfirmasi. Ulangi pembayaran yang sama.');
		if (session.shiftStatus.state === 'open' && session.shiftStatus.id === sale.shiftId)
			clearCart();
		localStorage.removeItem(key);
		return { receipt, orderNumber: Number(result.orderNumber), sale };
	};
	if (!navigator.locks) throw new Error('Browser tidak dapat mengunci pembayaran antartab.');
	return navigator.locks.request(key, { ifAvailable: true }, (lock) => {
		if (!lock) throw new Error('Pembayaran sedang diproses di tab lain.');
		return submit();
	});
}
