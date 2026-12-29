/**
 * State reaktif halaman pembayaran POS (`/pos/bayar`).
 * Mengelola status modal, nominal, alur koordinator kios (termasuk revisi keranjang
 * dan retry terpisah), serta delegasi quote, submit, dan cetak struk.
 */

import { goto } from '$app/navigation';
import { ErrorHandler } from '$lib/utils/errorHandling';
import { userRole } from '$lib/stores/userRole.svelte';
import { matchesStoredCart, posCart } from '$lib/stores/posCart.svelte';
import { showToast } from '$lib/stores/toastState.svelte';
import { selectedBranch } from '$lib/stores/selectedBranch.svelte';
import { getSesiAktif } from '$lib/services/sesiTokoService';
import { kioskPosCartKey } from '$lib/services/kioskPosSession';
import { payKiosk } from '$lib/services/kioskPosPayment';
import type { ReceiptSettings } from '$lib/types/laporan';
import type { TokoSession } from '$lib/types/store';
import type { CartItem } from '$lib/types/cart';
import { BayarView } from './bayarView.svelte';
import * as bayarQuote from './bayarQuote';
import * as bayarSubmit from './bayarSubmit';
import { generateTransactionCode, loadReceiptSettings, printBayarReceipt } from './bayarPrint';

class BayarState extends BayarView {
	readonly #cartStore = this._kiosk?.cart ?? posCart;
	#viewedRevision: string | null = null;

	#meta = {
		transactionId: '',
		transactionCode: '',
		activeQuoteToken: '',
		quoteExpiresAt: '',
		pengaturanStruk: null as ReceiptSettings | null,
		sesiAktif: null as TokoSession | null
	};

	cartItemKey = (item: CartItem) => this.#cartStore.cartItemKey(item);

	cekSesiTokoAktif = async () => {
		this.#meta.sesiAktif = await getSesiAktif();
	};

	fetchPengaturanStruk = async () => {
		const loaded = await loadReceiptSettings();
		if (loaded) this.#meta.pengaturanStruk = loaded;
	};

	init = () => {
		this.cart = [...this.#cartStore.items];
		this.#viewedRevision = this.#cartStore.revision;
		if (this._kiosk) {
			this._readPendingPayment();
			return;
		}
		this.#meta.transactionId = crypto.randomUUID();
		this.#meta.transactionCode = generateTransactionCode();
		this._nomorPesanan = null;
		this.cekSesiTokoAktif();
		this.fetchPengaturanStruk();
	};

	clearCartStorage = (): void => {
		this.cart = [];
		this.#cartStore.clearCart();
	};

	handleCancel = () => {
		this._showCancelModal = true;
	};
	confirmCancel = () => {
		this._showCancelModal = false;
		const session = this._kiosk?.session;
		if (
			!session ||
			(session.shiftStatus.state === 'open' &&
				matchesStoredCart(
					kioskPosCartKey(session.branch, session.userId, session.shiftStatus.id),
					this.cart,
					this.#viewedRevision
				))
		) {
			this.clearCartStorage();
		}
		goto('/pos');
	};
	closeModal = () => {
		this._showCancelModal = false;
	};
	closeNotifModal = () => {
		this.showNotifModal = false;
	};
	closeQrisWarning = () => {
		if (!this._isProcessingPayment) this._showQrisWarning = false;
	};
	closeCashModal = () => {
		if (!this._isProcessingPayment) this._showCashModal = false;
	};

	#prepareLocalPrice = (): 'ready' | 'failed' => {
		this.setOffline(true);
		if (bayarQuote.hasValidOfflineCatalog(this.cart)) return 'ready';
		this._showErrorNotif(bayarQuote.OFFLINE_CATALOG_EXPIRED_MESSAGE);
		return 'failed';
	};

	#prepareOnlineQuote = async (): Promise<'ready' | 'changed' | 'failed'> => {
		const outcome = await bayarQuote.requestOnlinePosQuote(this.cart, this._cartSummary.total);
		if (outcome.status === 'fallback_offline') return this.#prepareLocalPrice();
		if (outcome.status === 'failed') {
			this.#meta.activeQuoteToken = '';
			this.#meta.quoteExpiresAt = '';
			this._quotedTotal = null;
			this._showErrorNotif(outcome.errorMessage);
			return 'failed';
		}
		this.cart = outcome.cart;
		posCart.items = this.cart;
		this.#meta.activeQuoteToken = outcome.quoteToken;
		this.#meta.quoteExpiresAt = outcome.quoteExpiresAt;
		this._quotedTotal = outcome.quotedTotal;
		this._committedReceipt = null;
		if (outcome.status === 'changed' && outcome.changedMessage) {
			this._notify(outcome.changedMessage, 'warning');
			return 'changed';
		}
		return 'ready';
	};

	handleBayar = async () => {
		if (this._kiosk) {
			if (
				this._kiosk.session.shiftStatus.state !== 'open' ||
				(this._coordinatedOffline &&
					((this.paymentMethod !== 'tunai' && this.paymentMethod !== 'qris') ||
						!this._kiosk.queueReady()))
			) {
				this._notify(
					'Pastikan toko buka dan HP siap menyimpan pembayaran saat tanpa koneksi.',
					'error'
				);
				return;
			}
			if (this._pendingKiosk || this.kioskCartIssue || !this.cart.length) return;
			if (this.paymentMethod === 'tunai') {
				this._showCashModal = true;
				this.cashReceived = '';
			} else {
				this._showQrisWarning = true;
			}
			return;
		}
		const stockError = await bayarQuote.checkStrictStockBeforeCheckout(
			this.cart,
			selectedBranch.value
		);
		if (stockError) {
			this._showErrorNotif(stockError);
			return;
		}
		const quoteStatus = this._isOffline
			? this.#prepareLocalPrice()
			: await this.#prepareOnlineQuote();
		if (quoteStatus !== 'ready') return;
		if (this.paymentMethod === 'tunai') {
			this._showCashModal = true;
			this.cashReceived = '';
		} else {
			this._showQrisWarning = true;
		}
	};

	#runPaymentProcessing = async (task: () => Promise<void>) => {
		this._isProcessingPayment = true;
		this._paymentTakingLong = false;
		const timer = setTimeout(() => (this._paymentTakingLong = true), 8000);
		try {
			await task();
		} finally {
			clearTimeout(timer);
			this._isProcessingPayment = false;
			this._paymentTakingLong = false;
		}
	};

	confirmQrisChecked = async () => {
		if (this._isProcessingPayment) return;
		if (this._coordinatedOffline && !this._kiosk?.queueReady()) {
			this._notify('Sambungkan internet untuk menyiapkan pembayaran di HP ini.', 'error');
			return;
		}
		if (!this._kiosk) {
			const readinessError = bayarQuote.validateQrisQuoteReadiness({
				cart: this.cart,
				isOffline: this._isOffline,
				activeQuoteToken: this.#meta.activeQuoteToken,
				quoteExpiresAt: this.#meta.quoteExpiresAt
			});
			if (readinessError) {
				this._showQrisWarning = false;
				this._showErrorNotif(readinessError);
				return;
			}
		}
		await this.#runPaymentProcessing(async () => {
			this._showQrisWarning = false;
			this.cashReceived = this.totalHarga.toString();
			if (await this.#catatTransaksiKeLaporan()) {
				if (!this._kiosk) this.clearCartStorage();
				this._showSuccessModal = true;
			}
		});
	};

	finishCash = async () => {
		if (this._isProcessingPayment) return;
		const validationError = bayarSubmit.validateCashCompletion(this.cashReceived, this.totalHarga);
		if (validationError) {
			this._showErrorNotif(validationError);
			return;
		}
		await this.#runPaymentProcessing(async () => {
			if (await this.#catatTransaksiKeLaporan()) {
				bayarSubmit.logCashPaymentCompleted({
					paymentMethod: this.paymentMethod,
					totalAmount: this.totalHarga,
					cashReceived: this.cashReceived,
					change: this.kembalian,
					itemsCount: this.cart.length,
					queuedOffline: this._transactionQueuedOffline
				});
				if (!this._kiosk) this.clearCartStorage();
				this._showCashModal = false;
				this._showSuccessModal = true;
			}
		});
	};

	#recordKioskPayment = async (action: 'new' | 'retry'): Promise<boolean> => {
		if (!this._kiosk) return false;
		try {
			const result = await payKiosk(
				this._kiosk.session,
				action === 'retry'
					? { action }
					: {
							action,
							cart: this.cart,
							payment: this.paymentMethod === 'qris' ? 'qris' : 'tunai',
							cash: Number(this.cashReceived),
							customerName: this.customerName,
							offline: this._coordinatedOffline,
							canQueue: this._kiosk.queueReady,
							cartRevision: this.#viewedRevision
						},
				this.clearCartStorage
			);
			if ('review' in result) {
				this._readPendingPayment();
				this._showCashModal = false;
				showToast(
					'Transaksi perlu diperiksa. Jangan tagih ulang; lihat alasannya di Kasir.',
					'warning'
				);
				await goto('/pos');
				return false;
			}
			this._legacyDraft = result.legacyDraft;
			this._transactionQueuedOffline = result.queued;
			this._committedReceipt = result.queued ? null : result.receipt;
			this._quotedTotal = result.queued ? result.total : result.receipt.total_amount;
			this._nomorPesanan = result.queued ? null : result.orderNumber;
			this.paymentMethod = result.sale.payment;
			this.customerName = result.queued
				? result.sale.customerName
				: (result.receipt.customer_name ?? '');
			this.cashReceived = String(result.queued ? result.sale.cash : result.receipt.cash_received);
			this._pendingKiosk = false;
			this._pendingKioskOffline = false;
			return true;
		} catch (error) {
			this._readPendingPayment();
			if (this._pendingKiosk) this._showCashModal = false;
			this._notify(ErrorHandler.extractErrorMessage(error), 'error');
			return false;
		}
	};

	retryKioskPayment = async () => {
		if (this._isProcessingPayment || !this._pendingKiosk) return;
		this._isProcessingPayment = true;
		try {
			if (await this.#recordKioskPayment('retry')) {
				this._showCashModal = false;
				this._showSuccessModal = true;
			}
		} finally {
			this._isProcessingPayment = false;
		}
	};

	#catatTransaksiKeLaporan = async (): Promise<boolean> => {
		if (this._kiosk) return this.#recordKioskPayment('new');
		this._transactionQueuedOffline = false;
		await this.cekSesiTokoAktif();
		const result = await bayarSubmit.submitPosTransaction({
			cart: this.cart,
			totalHarga: this.totalHarga,
			totalQty: this.totalQty,
			cashReceived: this.cashReceived,
			paymentMethod: this.paymentMethod,
			customerName: this.customerName,
			transactionId: this.#meta.transactionId,
			transactionCode: this.#meta.transactionCode,
			activeQuoteToken: this.#meta.activeQuoteToken,
			quoteExpiresAt: this.#meta.quoteExpiresAt,
			isOffline: this._isOffline,
			currentUserRole: userRole.value || '',
			sesiAktif: this.#meta.sesiAktif,
			branchId: selectedBranch.value,
			existingReceipt: this._committedReceipt,
			snapshot: (value) => $state.snapshot(value),
			notify: this._notify
		});
		if (!result.ok) {
			if (result.receipt) this._committedReceipt = result.receipt;
			return false;
		}
		this._committedReceipt = result.receipt;
		if (result.queuedOffline) {
			this._transactionQueuedOffline = true;
		} else {
			this._quotedTotal = result.quotedTotal;
			this._nomorPesanan = result.nomorPesanan;
		}
		return true;
	};

	printStrukViaEscPosService = async () => {
		if (this._isPrinting) return;
		this._isPrinting = true;
		try {
			await printBayarReceipt({
				receipt: this._committedReceipt,
				cart: this.cart,
				settings: this.#meta.pengaturanStruk,
				nomorHarian: this._nomorPesanan,
				customerName: this.customerName,
				total: this.totalHarga,
				paymentMethod: this.paymentMethod,
				cashReceived: parseInt(this.cashReceived) || 0,
				change: this.kembalian,
				queuedOffline: this._transactionQueuedOffline
			});
		} finally {
			this._isPrinting = false;
		}
	};

	addCashTemplate = (nom: number) => {
		this.cashReceived = bayarQuote.addCashTemplateAmount(this.cashReceived, nom);
	};
	setExactCash = () => {
		this.cashReceived = (this.totalHarga > 0 ? this.totalHarga : 0).toString();
	};
	handleKeypad = (val: string | number) => {
		this.cashReceived = bayarQuote.applyCashKeypad(this.cashReceived, val);
	};
	handleAddCashTemplate = (t: number) => this.addCashTemplate(t);
	handleSetExactCash = () => this.setExactCash();
	handleKeypadButton = (key: string | number) => {
		this.cashReceived = bayarQuote.applyCashKeypadButton(this.cashReceived, key);
	};
	handleSetPaymentMethod = (id: string) => {
		if ((this._coordinatedOffline || this._isOffline) && id !== 'tunai' && id !== 'qris') {
			this._showErrorNotif('Metode pembayaran tidak tersedia saat offline.');
			return;
		}
		this.paymentMethod = id;
	};
	handleBackToKasir = () => {
		this._showSuccessModal = false;
		if (!this._kiosk) this.clearCartStorage();
		goto('/pos');
	};
	handleGoToAntrean = () => {
		this._showSuccessModal = false;
		if (!this._kiosk) this.clearCartStorage();
		goto('/antrean?tab=processing');
	};
	setOffline = (value: boolean) => {
		this._isOffline = value;
		if (this._isOffline) {
			this.#meta.activeQuoteToken = '';
			this.#meta.quoteExpiresAt = '';
			this._quotedTotal = null;
			if (this.paymentMethod && this.paymentMethod !== 'tunai' && this.paymentMethod !== 'qris') {
				this.paymentMethod = 'tunai';
			}
		}
	};
}

export function createBayarState() {
	return new BayarState();
}
