/**
 * State reaktif halaman pembayaran POS (`/pos/bayar`).
 * Mengelola status modal, nominal, alur koordinator kios (termasuk revisi keranjang
 * dan retry terpisah), serta delegasi quote, submit, dan cetak struk.
 */

import { goto } from '$app/navigation';
import { formatRupiah } from '$lib/utils/currency';
import { calculateCartTotal } from '$lib/utils/cartPricing';
import { ErrorHandler } from '$lib/utils/errorHandling';
import { userRole } from '$lib/stores/userRole.svelte';
import { matchesStoredCart, posCart } from '$lib/stores/posCart.svelte';
import { showToast } from '$lib/stores/toastState.svelte';
import { selectedBranch } from '$lib/stores/selectedBranch.svelte';
import { getSesiAktif } from '$lib/services/sesiTokoService';
import { getKioskPos, kioskPosCartKey } from '$lib/services/kioskPosSession';
import { payKiosk, readPendingKioskPayment } from '$lib/services/kioskPosPayment';
import { kioskPaymentLines } from '$lib/utils/kioskPaymentLines';
import type { CommittedReceipt } from '$lib/utils/saleReceipt';
import type { ReceiptSnapshot } from '$lib/utils/receiptSnapshot';
import type { ReceiptSettings } from '$lib/types/laporan';
import type { TokoSession } from '$lib/types/store';
import type { CartItem } from '$lib/types/cart';
import type { NotifModalType } from '$lib/types';
import * as bayarQuote from './bayarQuote';
import * as bayarSubmit from './bayarSubmit';
import { generateTransactionCode, loadReceiptSettings, printBayarReceipt } from './bayarPrint';

class BayarState {
	readonly #kiosk = getKioskPos();
	readonly #cartStore = this.#kiosk?.cart ?? posCart;

	cart = $state<CartItem[]>([]);
	customerName = $state('');
	paymentMethod = $state('');
	#isOffline = $state(false);
	cashReceived = $state('');
	showNotifModal = $state(false);

	#pendingKiosk = $state(false);
	#pendingKioskOffline = $state(false);
	#pendingKioskReview = $state(false);
	#legacyDraft = $state(false);
	#viewedRevision: string | null = null;
	#showCancelModal = $state(false);
	#showCashModal = $state(false);
	#isProcessingPayment = $state(false);
	#paymentTakingLong = $state(false);
	#showSuccessModal = $state(false);
	#isPrinting = $state(false);
	#showQrisWarning = $state(false);
	/** Nomor antrean harian resmi; null = offline menunggu sinkron. */
	#nomorPesanan = $state<number | null>(null);
	#transactionQueuedOffline = $state(false);
	#notifModalMsg = $state('');
	#notifModalType = $state<NotifModalType>('warning');
	#quotedTotal = $state<number | null>(null);
	#committedReceipt = $state<CommittedReceipt | ReceiptSnapshot | null>(null);

	#meta = {
		transactionId: '',
		transactionCode: '',
		activeQuoteToken: '',
		quoteExpiresAt: '',
		pengaturanStruk: null as ReceiptSettings | null,
		sesiAktif: null as TokoSession | null
	};

	readonly #coordinatedOffline = $derived(
		Boolean(this.#kiosk && (this.#isOffline || this.#kiosk.offline()))
	);
	readonly currentUserRole = $derived(userRole.value || '');
	#cartSummary = $derived(calculateCartTotal(this.cart));
	readonly totalQty = $derived(this.#cartSummary.items);
	readonly totalHarga = $derived(this.#quotedTotal ?? this.#cartSummary.total);
	readonly kembalian = $derived(
		this.#committedReceipt?.change ?? (parseInt(this.cashReceived) || 0) - this.totalHarga
	);
	readonly formattedCashReceived = $derived(
		this.cashReceived ? formatRupiah(parseInt(this.cashReceived)) : ''
	);
	readonly kioskCartIssue = $derived.by(() => {
		if (!this.#kiosk || this.#pendingKiosk || this.#showSuccessModal || !this.cart.length)
			return '';
		try {
			kioskPaymentLines(this.cart, this.#kiosk.session.products);
			return '';
		} catch (error) {
			return ErrorHandler.extractErrorMessage(error);
		}
	});
	readonly canPay = $derived(
		Boolean(
			!this.#pendingKiosk &&
			!this.kioskCartIssue &&
			(!this.#coordinatedOffline ||
				((this.paymentMethod === 'tunai' || this.paymentMethod === 'qris') &&
					this.#kiosk?.queueReady())) &&
			this.paymentMethod &&
			this.customerName.trim() &&
			this.cart.length > 0 &&
			(!this.#isOffline || this.paymentMethod === 'tunai' || this.paymentMethod === 'qris')
		)
	);

	readonly kiosk = Boolean(this.#kiosk);
	get pendingKiosk() {
		return this.#pendingKiosk;
	}
	get pendingKioskReview() {
		return this.#pendingKioskReview;
	}
	get legacyDraft() {
		return this.#legacyDraft;
	}
	get pendingKioskOffline() {
		return this.#pendingKioskOffline;
	}
	get canQueueKiosk() {
		return this.#kiosk?.queueReady() ?? false;
	}
	get isOffline() {
		return this.#isOffline || this.#coordinatedOffline;
	}
	set isOffline(v: boolean) {
		this.#isOffline = v;
	}
	get showCancelModal() {
		return this.#showCancelModal;
	}
	get showCashModal() {
		return this.#showCashModal && !this.kioskCartIssue;
	}
	get isProcessingPayment() {
		return this.#isProcessingPayment;
	}
	get paymentTakingLong() {
		return this.#paymentTakingLong;
	}
	get showSuccessModal() {
		return this.#showSuccessModal;
	}
	get isPrinting() {
		return this.#isPrinting;
	}
	get showQrisWarning() {
		return this.#showQrisWarning && !this.kioskCartIssue;
	}
	get nomorPesanan() {
		return this.#nomorPesanan;
	}
	get transactionQueuedOffline() {
		return this.#transactionQueuedOffline;
	}
	get notifModalMsg() {
		return this.#notifModalMsg;
	}
	get notifModalType() {
		return this.#notifModalType;
	}

	cartItemKey = (item: CartItem) => this.#cartStore.cartItemKey(item);

	#notify = (message: string, type: NotifModalType) => {
		this.#notifModalMsg = message;
		this.#notifModalType = type;
		this.showNotifModal = true;
	};

	#showErrorNotif = (message: string) => showToast(message, 'error');

	#readPendingPayment = () => {
		if (!this.#kiosk) return;
		try {
			const pending = readPendingKioskPayment(this.#kiosk.session);
			this.#pendingKiosk = pending !== null;
			this.#pendingKioskOffline = pending?.queuedAt !== undefined;
			this.#pendingKioskReview = Boolean(pending?.review);
		} catch {
			this.#pendingKiosk = true;
			this.#pendingKioskOffline = false;
			this.#pendingKioskReview = false;
		}
	};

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
		if (this.#kiosk) {
			this.#readPendingPayment();
			return;
		}
		this.#meta.transactionId = crypto.randomUUID();
		this.#meta.transactionCode = generateTransactionCode();
		this.#nomorPesanan = null;
		this.cekSesiTokoAktif();
		this.fetchPengaturanStruk();
	};

	clearCartStorage = (): void => {
		this.cart = [];
		this.#cartStore.clearCart();
	};

	handleCancel = () => {
		this.#showCancelModal = true;
	};
	confirmCancel = () => {
		this.#showCancelModal = false;
		const session = this.#kiosk?.session;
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
		this.#showCancelModal = false;
	};
	closeNotifModal = () => {
		this.showNotifModal = false;
	};
	closeQrisWarning = () => {
		if (!this.#isProcessingPayment) this.#showQrisWarning = false;
	};
	closeCashModal = () => {
		if (!this.#isProcessingPayment) this.#showCashModal = false;
	};

	#prepareLocalPrice = (): 'ready' | 'failed' => {
		this.setOffline(true);
		if (bayarQuote.hasValidOfflineCatalog(this.cart)) return 'ready';
		this.#showErrorNotif(bayarQuote.OFFLINE_CATALOG_EXPIRED_MESSAGE);
		return 'failed';
	};

	#prepareOnlineQuote = async (): Promise<'ready' | 'changed' | 'failed'> => {
		const outcome = await bayarQuote.requestOnlinePosQuote(this.cart, this.#cartSummary.total);
		if (outcome.status === 'fallback_offline') return this.#prepareLocalPrice();
		if (outcome.status === 'failed') {
			this.#meta.activeQuoteToken = '';
			this.#meta.quoteExpiresAt = '';
			this.#quotedTotal = null;
			this.#showErrorNotif(outcome.errorMessage);
			return 'failed';
		}
		this.cart = outcome.cart;
		posCart.items = this.cart;
		this.#meta.activeQuoteToken = outcome.quoteToken;
		this.#meta.quoteExpiresAt = outcome.quoteExpiresAt;
		this.#quotedTotal = outcome.quotedTotal;
		this.#committedReceipt = null;
		if (outcome.status === 'changed' && outcome.changedMessage) {
			this.#notify(outcome.changedMessage, 'warning');
			return 'changed';
		}
		return 'ready';
	};

	handleBayar = async () => {
		if (this.#kiosk) {
			if (
				this.#kiosk.session.shiftStatus.state !== 'open' ||
				(this.#coordinatedOffline &&
					((this.paymentMethod !== 'tunai' && this.paymentMethod !== 'qris') ||
						!this.#kiosk.queueReady()))
			) {
				this.#notify(
					'Pastikan toko buka dan HP siap menyimpan pembayaran saat tanpa koneksi.',
					'error'
				);
				return;
			}
			if (this.#pendingKiosk || this.kioskCartIssue || !this.cart.length) return;
			if (this.paymentMethod === 'tunai') {
				this.#showCashModal = true;
				this.cashReceived = '';
			} else {
				this.#showQrisWarning = true;
			}
			return;
		}
		const stockError = await bayarQuote.checkStrictStockBeforeCheckout(
			this.cart,
			selectedBranch.value
		);
		if (stockError) {
			this.#showErrorNotif(stockError);
			return;
		}
		const quoteStatus = this.#isOffline
			? this.#prepareLocalPrice()
			: await this.#prepareOnlineQuote();
		if (quoteStatus !== 'ready') return;
		if (this.paymentMethod === 'tunai') {
			this.#showCashModal = true;
			this.cashReceived = '';
		} else {
			this.#showQrisWarning = true;
		}
	};

	#runPaymentProcessing = async (task: () => Promise<void>) => {
		this.#isProcessingPayment = true;
		this.#paymentTakingLong = false;
		const timer = setTimeout(() => (this.#paymentTakingLong = true), 8000);
		try {
			await task();
		} finally {
			clearTimeout(timer);
			this.#isProcessingPayment = false;
			this.#paymentTakingLong = false;
		}
	};

	confirmQrisChecked = async () => {
		if (this.#isProcessingPayment) return;
		if (this.#coordinatedOffline && !this.#kiosk?.queueReady()) {
			this.#notify('Sambungkan internet untuk menyiapkan pembayaran di HP ini.', 'error');
			return;
		}
		if (!this.#kiosk) {
			const readinessError = bayarQuote.validateQrisQuoteReadiness({
				cart: this.cart,
				isOffline: this.#isOffline,
				activeQuoteToken: this.#meta.activeQuoteToken,
				quoteExpiresAt: this.#meta.quoteExpiresAt
			});
			if (readinessError) {
				this.#showQrisWarning = false;
				this.#showErrorNotif(readinessError);
				return;
			}
		}
		await this.#runPaymentProcessing(async () => {
			this.#showQrisWarning = false;
			this.cashReceived = this.totalHarga.toString();
			if (await this.#catatTransaksiKeLaporan()) {
				if (!this.#kiosk) this.clearCartStorage();
				this.#showSuccessModal = true;
			}
		});
	};

	finishCash = async () => {
		if (this.#isProcessingPayment) return;
		const validationError = bayarSubmit.validateCashCompletion(this.cashReceived, this.totalHarga);
		if (validationError) {
			this.#showErrorNotif(validationError);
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
					queuedOffline: this.#transactionQueuedOffline
				});
				if (!this.#kiosk) this.clearCartStorage();
				this.#showCashModal = false;
				this.#showSuccessModal = true;
			}
		});
	};

	#recordKioskPayment = async (action: 'new' | 'retry'): Promise<boolean> => {
		if (!this.#kiosk) return false;
		try {
			const result = await payKiosk(
				this.#kiosk.session,
				action === 'retry'
					? { action }
					: {
							action,
							cart: this.cart,
							payment: this.paymentMethod === 'qris' ? 'qris' : 'tunai',
							cash: Number(this.cashReceived),
							customerName: this.customerName,
							offline: this.#coordinatedOffline,
							canQueue: this.#kiosk.queueReady,
							cartRevision: this.#viewedRevision
						},
				this.clearCartStorage
			);
			if ('review' in result) {
				this.#readPendingPayment();
				this.#showCashModal = false;
				showToast(
					'Transaksi perlu diperiksa. Jangan tagih ulang; lihat alasannya di Kasir.',
					'warning'
				);
				await goto('/pos');
				return false;
			}
			this.#legacyDraft = result.legacyDraft;
			this.#transactionQueuedOffline = result.queued;
			this.#committedReceipt = result.queued ? null : result.receipt;
			this.#quotedTotal = result.queued ? result.total : result.receipt.total_amount;
			this.#nomorPesanan = result.queued ? null : result.orderNumber;
			this.paymentMethod = result.sale.payment;
			this.customerName = result.queued
				? result.sale.customerName
				: (result.receipt.customer_name ?? '');
			this.cashReceived = String(result.queued ? result.sale.cash : result.receipt.cash_received);
			this.#pendingKiosk = false;
			this.#pendingKioskOffline = false;
			return true;
		} catch (error) {
			this.#readPendingPayment();
			if (this.#pendingKiosk) this.#showCashModal = false;
			this.#notify(ErrorHandler.extractErrorMessage(error), 'error');
			return false;
		}
	};

	retryKioskPayment = async () => {
		if (this.#isProcessingPayment || !this.#pendingKiosk) return;
		this.#isProcessingPayment = true;
		try {
			if (await this.#recordKioskPayment('retry')) {
				this.#showCashModal = false;
				this.#showSuccessModal = true;
			}
		} finally {
			this.#isProcessingPayment = false;
		}
	};

	#catatTransaksiKeLaporan = async (): Promise<boolean> => {
		if (this.#kiosk) return this.#recordKioskPayment('new');
		this.#transactionQueuedOffline = false;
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
			isOffline: this.#isOffline,
			currentUserRole: userRole.value || '',
			sesiAktif: this.#meta.sesiAktif,
			branchId: selectedBranch.value,
			existingReceipt: this.#committedReceipt,
			snapshot: (value) => $state.snapshot(value),
			notify: this.#notify
		});
		if (!result.ok) {
			if (result.receipt) this.#committedReceipt = result.receipt;
			return false;
		}
		this.#committedReceipt = result.receipt;
		if (result.queuedOffline) {
			this.#transactionQueuedOffline = true;
		} else {
			this.#quotedTotal = result.quotedTotal;
			this.#nomorPesanan = result.nomorPesanan;
		}
		return true;
	};

	printStrukViaEscPosService = async () => {
		if (this.#isPrinting) return;
		this.#isPrinting = true;
		try {
			await printBayarReceipt({
				receipt: this.#committedReceipt,
				cart: this.cart,
				settings: this.#meta.pengaturanStruk,
				nomorHarian: this.#nomorPesanan,
				customerName: this.customerName,
				total: this.totalHarga,
				paymentMethod: this.paymentMethod,
				cashReceived: parseInt(this.cashReceived) || 0,
				change: this.kembalian,
				queuedOffline: this.#transactionQueuedOffline
			});
		} finally {
			this.#isPrinting = false;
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
		if ((this.#coordinatedOffline || this.#isOffline) && id !== 'tunai' && id !== 'qris') {
			this.#showErrorNotif('Metode pembayaran tidak tersedia saat offline.');
			return;
		}
		this.paymentMethod = id;
	};
	handleBackToKasir = () => {
		this.#showSuccessModal = false;
		if (!this.#kiosk) this.clearCartStorage();
		goto('/pos');
	};
	handleGoToAntrean = () => {
		this.#showSuccessModal = false;
		if (!this.#kiosk) this.clearCartStorage();
		goto('/antrean?tab=processing');
	};
	setOffline = (value: boolean) => {
		this.#isOffline = value;
		if (this.#isOffline) {
			this.#meta.activeQuoteToken = '';
			this.#meta.quoteExpiresAt = '';
			this.#quotedTotal = null;
			if (this.paymentMethod && this.paymentMethod !== 'tunai' && this.paymentMethod !== 'qris') {
				this.paymentMethod = 'tunai';
			}
		}
	};
}

export function createBayarState() {
	return new BayarState();
}
