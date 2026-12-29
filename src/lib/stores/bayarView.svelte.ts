import { formatRupiah } from '$lib/utils/currency';
import { calculateCartTotal } from '$lib/utils/cartPricing';
import { ErrorHandler } from '$lib/utils/errorHandling';
import { userRole } from '$lib/stores/userRole.svelte';
import { showToast } from '$lib/stores/toastState.svelte';
import { getKioskPos } from '$lib/services/kioskPosSession';
import { readPendingKioskPayment } from '$lib/services/kioskPosPayment';
import { kioskPaymentLines } from '$lib/utils/kioskPaymentLines';
import type { CommittedReceipt } from '$lib/utils/saleReceipt';
import type { ReceiptSnapshot } from '$lib/utils/receiptSnapshot';
import type { CartItem } from '$lib/types/cart';
import type { NotifModalType } from '$lib/types';

/** Status tampilan pembayaran (modal, nominal, kios tertunda); alurnya di `BayarState`. */
export class BayarView {
	protected readonly _kiosk = getKioskPos();

	cart = $state<CartItem[]>([]);
	customerName = $state('');
	paymentMethod = $state('');
	protected _isOffline = $state(false);
	cashReceived = $state('');
	showNotifModal = $state(false);

	protected _pendingKiosk = $state(false);
	protected _pendingKioskOffline = $state(false);
	protected _pendingKioskReview = $state(false);
	protected _legacyDraft = $state(false);
	protected _showCancelModal = $state(false);
	protected _showCashModal = $state(false);
	protected _isProcessingPayment = $state(false);
	protected _paymentTakingLong = $state(false);
	protected _showSuccessModal = $state(false);
	protected _isPrinting = $state(false);
	protected _showQrisWarning = $state(false);
	/** Nomor antrean harian resmi; null = offline menunggu sinkron. */
	protected _nomorPesanan = $state<number | null>(null);
	protected _transactionQueuedOffline = $state(false);
	protected _notifModalMsg = $state('');
	protected _notifModalType = $state<NotifModalType>('warning');
	protected _quotedTotal = $state<number | null>(null);
	protected _committedReceipt = $state<CommittedReceipt | ReceiptSnapshot | null>(null);

	protected readonly _coordinatedOffline = $derived(
		Boolean(this._kiosk && (this._isOffline || this._kiosk.offline()))
	);
	readonly currentUserRole = $derived(userRole.value || '');
	protected _cartSummary = $derived(calculateCartTotal(this.cart));
	readonly totalQty = $derived(this._cartSummary.items);
	readonly totalHarga = $derived(this._quotedTotal ?? this._cartSummary.total);
	readonly kembalian = $derived(
		this._committedReceipt?.change ?? (parseInt(this.cashReceived) || 0) - this.totalHarga
	);
	readonly formattedCashReceived = $derived(
		this.cashReceived ? formatRupiah(parseInt(this.cashReceived)) : ''
	);
	readonly kioskCartIssue = $derived.by(() => {
		if (!this._kiosk || this._pendingKiosk || this._showSuccessModal || !this.cart.length)
			return '';
		try {
			kioskPaymentLines(this.cart, this._kiosk.session.products);
			return '';
		} catch (error) {
			return ErrorHandler.extractErrorMessage(error);
		}
	});
	readonly canPay = $derived(
		Boolean(
			!this._pendingKiosk &&
			!this.kioskCartIssue &&
			(!this._coordinatedOffline ||
				((this.paymentMethod === 'tunai' || this.paymentMethod === 'qris') &&
					this._kiosk?.queueReady())) &&
			this.paymentMethod &&
			this.customerName.trim() &&
			this.cart.length > 0 &&
			(!this._isOffline || this.paymentMethod === 'tunai' || this.paymentMethod === 'qris')
		)
	);

	readonly kiosk = Boolean(this._kiosk);
	get pendingKiosk() {
		return this._pendingKiosk;
	}
	get pendingKioskReview() {
		return this._pendingKioskReview;
	}
	get legacyDraft() {
		return this._legacyDraft;
	}
	get pendingKioskOffline() {
		return this._pendingKioskOffline;
	}
	get canQueueKiosk() {
		return this._kiosk?.queueReady() ?? false;
	}
	get isOffline() {
		return this._isOffline || this._coordinatedOffline;
	}
	set isOffline(v: boolean) {
		this._isOffline = v;
	}
	get showCancelModal() {
		return this._showCancelModal;
	}
	get showCashModal() {
		return this._showCashModal && !this.kioskCartIssue;
	}
	get isProcessingPayment() {
		return this._isProcessingPayment;
	}
	get paymentTakingLong() {
		return this._paymentTakingLong;
	}
	get showSuccessModal() {
		return this._showSuccessModal;
	}
	get isPrinting() {
		return this._isPrinting;
	}
	get showQrisWarning() {
		return this._showQrisWarning && !this.kioskCartIssue;
	}
	get nomorPesanan() {
		return this._nomorPesanan;
	}
	get transactionQueuedOffline() {
		return this._transactionQueuedOffline;
	}
	get notifModalMsg() {
		return this._notifModalMsg;
	}
	get notifModalType() {
		return this._notifModalType;
	}

	protected _notify = (message: string, type: NotifModalType) => {
		this._notifModalMsg = message;
		this._notifModalType = type;
		this.showNotifModal = true;
	};

	protected _showErrorNotif = (message: string) => showToast(message, 'error');

	protected _readPendingPayment = () => {
		if (!this._kiosk) return;
		try {
			const pending = readPendingKioskPayment(this._kiosk.session);
			this._pendingKiosk = pending !== null;
			this._pendingKioskOffline = pending?.queuedAt !== undefined;
			this._pendingKioskReview = Boolean(pending?.review);
		} catch {
			this._pendingKiosk = true;
			this._pendingKioskOffline = false;
			this._pendingKioskReview = false;
		}
	};
}
