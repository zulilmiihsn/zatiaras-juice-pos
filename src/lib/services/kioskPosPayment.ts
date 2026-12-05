import { roundMoney } from '$lib/utils/money';
import type { CartItem } from '$lib/types/cart';
import { parseKioskSale, parseKioskSaleLines } from '$lib/utils/kioskSaleInput';
import { hasScopedCart, matchesStoredCart, storedCartRevision } from '$lib/stores/posCart.svelte';
import { kioskPosCartKey, type KioskPosSession } from './kioskPosSession';
import {
	deliverKioskSale,
	queueKioskSale,
	storeKioskSaleForReview,
	type KioskSaleIntent,
	type KioskSaleScope
} from './kioskSaleOutbox';

type PendingPayment = KioskSaleIntent & {
	queuedAt?: number;
	cartRevision?: string;
	review?: string;
};

function cartLines(cart: CartItem[]) {
	return cart.map((item) => ({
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
	}));
}

export function kioskPaymentLines(cart: CartItem[]) {
	return parseKioskSaleLines(cartLines(cart));
}

function pendingKey(session: KioskSaleScope) {
	return 'pos_kiosk_pending:' + JSON.stringify([session.branch, session.userId]);
}

export function readPendingKioskPayment(session: KioskSaleScope): PendingPayment | null {
	const raw = localStorage.getItem(pendingKey(session));
	return raw ? (JSON.parse(raw) as PendingPayment) : null;
}

function totalOf(sale: KioskSaleIntent) {
	return roundMoney(sale.lines.reduce((sum, line) => sum + line.unitPrice * line.qty, 0));
}

export async function payKiosk(
	session: KioskPosSession,
	cart: CartItem[],
	payment: 'tunai' | 'qris',
	cash: number,
	customerName: string,
	clearCart: () => void,
	options: {
		retryOnly: boolean;
		offline: boolean;
		canQueue: () => boolean;
		cartRevision: string | null;
	}
) {
	const key = pendingKey(session);
	const submit = async () => {
		let pending = readPendingKioskPayment(session);
		const isRetry = pending !== null;
		if (isRetry && !options.retryOnly)
			throw new Error(
				'Ada pembayaran belum terkonfirmasi. Periksa pembayaran sebelum melanjutkan.'
			);
		if (!pending) {
			if (options.retryOnly) throw new Error('Tidak ada pembayaran yang perlu dikirim ulang.');
			if (session.shiftStatus.state !== 'open') throw new Error('Toko belum buka.');
			const offline = options.offline || !navigator.onLine;
			if (offline && (payment !== 'tunai' || !options.canQueue()))
				throw new Error('Sambungkan internet untuk menyiapkan pembayaran tunai di HP ini.');
			if (
				!options.cartRevision ||
				!matchesStoredCart(
					kioskPosCartKey(session.branch, session.userId, session.shiftStatus.id),
					cart,
					options.cartRevision
				)
			)
				throw new Error(
					'Keranjang berubah di tab lain. Buka kembali keranjang sebelum menerima pembayaran.'
				);
			pending = {
				id: crypto.randomUUID(),
				shiftId: session.shiftStatus.id,
				payment,
				cash: roundMoney(cash),
				customerName: customerName.trim(),
				qrisConfirmed: payment === 'qris',
				lines: kioskPaymentLines(cart),
				cartRevision: options.cartRevision,
				...(offline ? { queuedAt: Date.now() } : {})
			};
			parseKioskSale(pending);
			const total = totalOf(pending);
			if (
				!Number.isSafeInteger(total) ||
				total <= 0 ||
				(payment === 'tunai' && !(pending.cash >= total))
			)
				throw new Error('Nominal pembayaran tidak sesuai dengan keranjang.');
			// The same ID survives a crash between writing the outbox and clearing the cart.
			localStorage.setItem(key, JSON.stringify(pending));
		}
		const { queuedAt, cartRevision, review, ...sale } = pending;
		const complete = () => {
			if (session.shiftStatus.state === 'open' && session.shiftStatus.id === sale.shiftId) {
				const cartKey = kioskPosCartKey(session.branch, session.userId, sale.shiftId);
				// Equal items cannot prove ownership for pre-revision payments.
				if (cartRevision !== undefined && storedCartRevision(cartKey) === cartRevision) {
					clearCart();
					if (storedCartRevision(cartKey) === cartRevision && hasScopedCart(cartKey))
						throw new Error(
							'Penjualan tersimpan, tetapi keranjang belum bisa dibersihkan. Ulangi pembayaran yang sama.'
						);
				}
			}
			localStorage.removeItem(key);
		};
		const handOffForReview = async (reason: string) => {
			try {
				await storeKioskSaleForReview(session, sale, reason);
			} catch (cause) {
				throw new Error(
					'Catatan pemeriksaan belum tersimpan. Jangan tagih ulang. Coba simpan lagi.',
					{ cause }
				);
			}
			complete();
			window.dispatchEvent(new Event('kiosk-outbox-changed'));
			return { review: true } as const;
		};
		if (review) return handOffForReview(review);
		if (queuedAt !== undefined) {
			try {
				await queueKioskSale(session, sale, queuedAt);
			} catch (cause) {
				throw new Error('Pembayaran belum tersimpan di HP. Coba simpan pembayaran yang sama.', {
					cause
				});
			}
			complete();
			window.dispatchEvent(new Event('kiosk-outbox-changed'));
			return {
				queued: true,
				sale,
				total: totalOf(sale),
				legacyDraft: cartRevision === undefined
			} as const;
		}
		const result = await deliverKioskSale(session, sale).catch(() => {
			throw new Error('Status pembayaran belum terkonfirmasi. Ulangi pembayaran yang sama.');
		});
		if (!result.ok) {
			// Only the authenticated coordinator can identify the rejected sale. An unrelated
			// 409 or lost reply is not enough to retire an uncertain payment.
			if (isRetry && result.coordinatorRejected) {
				const reason =
					result.message + ' Jangan tagih ulang. Cocokkan pembayaran dan riwayat dengan pemilik.';
				// Persist the decision before moving stores: on quota failure/reload only retry the local write.
				localStorage.setItem(key, JSON.stringify({ ...pending, review: reason }));
				return handOffForReview(reason);
			}
			if (!isRetry && (result.status === 400 || result.status === 409))
				localStorage.removeItem(key);
			throw new Error(result.message);
		}
		complete();
		return {
			queued: false,
			legacyDraft: cartRevision === undefined,
			receipt: result.receipt,
			orderNumber: result.orderNumber,
			sale
		} as const;
	};
	if (!navigator.locks) throw new Error('Browser tidak dapat mengunci pembayaran antartab.');
	return navigator.locks.request(key, { ifAvailable: true }, (lock) => {
		if (!lock) throw new Error('Pembayaran sedang diproses di tab lain.');
		return submit();
	});
}
