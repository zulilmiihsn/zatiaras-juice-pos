import { roundMoney } from '$lib/utils/money';
import type { CartItem } from '$lib/types/cart';
import { parseKioskSale } from '$lib/utils/kioskSaleInput';
import { kioskPaymentLines } from '$lib/utils/kioskPaymentLines';
import { hasScopedCart, matchesStoredCart, storedCartRevision } from '$lib/stores/posCart.svelte';
import {
	KIOSK_PAYMENT_UNCERTAIN,
	isKioskTemporaryStatus,
	kioskPosCartKey,
	type KioskPosSession
} from './kioskPosSession';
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

function pendingKey(session: KioskSaleScope) {
	return 'pos_kiosk_pending:' + JSON.stringify([session.branch, session.userId]);
}

export function readPendingKioskPayment(session: KioskSaleScope): PendingPayment | null {
	const key = pendingKey(session);
	const raw = localStorage.getItem(key);
	if (!raw) return null;
	try {
		return JSON.parse(raw) as PendingPayment;
	} catch {
		// Catatan rusak tidak bisa dikirim ulang dan akan memblokir kasir. Simpan aslinya untuk diperiksa.
		localStorage.removeItem(key);
		localStorage.setItem(key + ':rusak', raw);
		return null;
	}
}

function totalOf(sale: KioskSaleIntent) {
	return roundMoney(sale.lines.reduce((sum, line) => sum + line.unitPrice * line.qty, 0));
}

type NewPayment = {
	action: 'new';
	cart: CartItem[];
	cartRevision: string | null;
	payment: KioskSaleIntent['payment'];
	cash: number;
	customerName: string;
	offline: boolean;
	canQueue: () => boolean;
};

export type KioskPaymentCommand = NewPayment | { action: 'retry' };

function createPaymentIntent(session: KioskPosSession, draft: NewPayment): PendingPayment {
	const { shiftStatus, branch, userId } = session;
	if (shiftStatus.state !== 'open') throw new Error('Toko belum buka.');
	const { cart, cartRevision, payment } = draft;
	const offline = draft.offline || !navigator.onLine;
	if (offline && ((payment !== 'tunai' && payment !== 'qris') || !draft.canQueue()))
		throw new Error('Sambungkan internet untuk menyiapkan pembayaran di HP ini.');
	if (
		!cartRevision ||
		!matchesStoredCart(kioskPosCartKey(branch, userId, shiftStatus.id), cart, cartRevision)
	)
		throw new Error(
			'Keranjang berubah di tab lain. Buka kembali keranjang sebelum menerima pembayaran.'
		);

	const intent: PendingPayment = {
		id: crypto.randomUUID(),
		shiftId: shiftStatus.id,
		payment,
		cash: roundMoney(draft.cash),
		customerName: draft.customerName.trim(),
		qrisConfirmed: payment === 'qris',
		lines: kioskPaymentLines(cart, session.products),
		cartRevision,
		...(offline ? { queuedAt: Date.now() } : {})
	};
	parseKioskSale(intent);
	const total = totalOf(intent);
	if (
		!Number.isSafeInteger(total) ||
		total <= 0 ||
		(payment === 'tunai' && !(intent.cash >= total))
	)
		throw new Error('Nominal pembayaran tidak sesuai dengan keranjang.');
	return intent;
}

function selectPaymentIntent(session: KioskPosSession, command: KioskPaymentCommand) {
	const pending = readPendingKioskPayment(session);
	if (command.action === 'retry') {
		if (!pending) throw new Error('Tidak ada pembayaran yang perlu dikirim ulang.');
		return pending;
	}
	if (pending)
		throw new Error('Ada pembayaran belum terkonfirmasi. Periksa pembayaran sebelum melanjutkan.');

	const intent = createPaymentIntent(session, command);
	// Persist the ID before writing the outbox or contacting the server.
	localStorage.setItem(pendingKey(session), JSON.stringify(intent));
	return intent;
}

function completePayment(session: KioskPosSession, intent: PendingPayment, clearCart: () => void) {
	const { shiftStatus, branch, userId } = session;
	const { shiftId, cartRevision } = intent;
	// Identical items cannot establish ownership for pre-revision payments.
	if (shiftStatus.state === 'open' && shiftStatus.id === shiftId && cartRevision !== undefined) {
		const cartKey = kioskPosCartKey(branch, userId, shiftId);
		if (storedCartRevision(cartKey) === cartRevision) {
			clearCart();
			if (storedCartRevision(cartKey) === cartRevision && hasScopedCart(cartKey))
				throw new Error(
					'Penjualan tersimpan, tetapi keranjang belum bisa dibersihkan. Ulangi pembayaran yang sama.'
				);
		}
	}
	localStorage.removeItem(pendingKey(session));
}

async function submitPaymentIntent(
	session: KioskPosSession,
	intent: PendingPayment,
	action: KioskPaymentCommand['action'],
	clearCart: () => void
) {
	const { queuedAt, cartRevision, review, ...sale } = intent;
	const legacyDraft = cartRevision === undefined;
	const complete = () => completePayment(session, intent, clearCart);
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
			await queueKioskSale(session, sale, queuedAt, session.products);
		} catch (cause) {
			throw new Error('Pembayaran belum tersimpan di HP. Coba simpan pembayaran yang sama.', {
				cause
			});
		}
		complete();
		window.dispatchEvent(new Event('kiosk-outbox-changed'));
		return { queued: true, sale, total: totalOf(sale), legacyDraft } as const;
	}

	const result = await deliverKioskSale(session, sale).catch(() => {
		window.dispatchEvent(new Event(KIOSK_PAYMENT_UNCERTAIN));
		throw new Error('Status pembayaran belum terkonfirmasi. Ulangi pembayaran yang sama.');
	});
	if (!result.ok) {
		if (isKioskTemporaryStatus(result.status))
			window.dispatchEvent(new Event(KIOSK_PAYMENT_UNCERTAIN));
		// An unrelated 409 or lost reply cannot retire an uncertain payment.
		if ((action === 'retry' || sale.qrisConfirmed) && result.coordinatorRejected) {
			const reason =
				result.message + ' Jangan tagih ulang. Cocokkan pembayaran dan riwayat dengan pemilik.';
			// If IndexedDB is full, resume the local handoff without contacting the coordinator again.
			localStorage.setItem(pendingKey(session), JSON.stringify({ ...intent, review: reason }));
			return handOffForReview(reason);
		}
		if (action === 'new' && (result.status === 400 || result.status === 409))
			localStorage.removeItem(pendingKey(session));
		throw new Error(result.message);
	}

	complete();
	window.dispatchEvent(new Event('kiosk-sale-delivered'));
	return {
		queued: false,
		legacyDraft,
		receipt: result.receipt,
		orderNumber: result.orderNumber,
		sale
	} as const;
}

export async function payKiosk(
	session: KioskPosSession,
	command: KioskPaymentCommand,
	clearCart: () => void
) {
	if (!navigator.locks) throw new Error('Browser tidak dapat mengunci pembayaran antartab.');
	return navigator.locks.request(pendingKey(session), { ifAvailable: true }, (lock) => {
		if (!lock) throw new Error('Pembayaran sedang diproses di tab lain.');
		const intent = selectPaymentIntent(session, command);
		return submitPaymentIntent(session, intent, command.action, clearCart);
	});
}
