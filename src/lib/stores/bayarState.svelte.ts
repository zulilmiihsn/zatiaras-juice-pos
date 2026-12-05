import { isOwnerRole, isKasirRole } from '$lib/utils/roles';
import { goto } from '$app/navigation';
import { validateNumber } from '$lib/utils/validation';
import { calculateCartTotal } from '$lib/utils/cartPricing';
import { securityUtils } from '$lib/utils/security';
import { userRole } from '$lib/stores/userRole.svelte';
import { matchesStoredCart, posCart } from '$lib/stores/posCart.svelte';
import {
	buildOfflineReceipt,
	buildSaleReceiptPrint,
	type CommittedReceipt
} from '$lib/utils/saleReceipt';
import { printReceiptUnified } from '$lib/services/printerEngine';
import { addPendingTransaction } from '$lib/utils/offline';
import { ErrorHandler, parseApiError } from '$lib/utils/errorHandling';
import { formatRupiah } from '$lib/utils/currency';
import { showToast } from '$lib/stores/toastState.svelte';
import { transactionService } from '$lib/services/transactionService';
import { cacheOrchestrator } from '$lib/utils/cacheOrchestrator';
import { refreshBus } from '$lib/utils/refreshBus';
import { getSesiAktif } from '$lib/services/sesiTokoService';
import { fetchWithCsrfRetry } from '$lib/utils/csrf';
import { productService } from '$lib/services/productService';
import { prepareCheckoutNotificationOrigin } from '$lib/services/orderNotificationService';
import { readCachedStockPolicy } from '$lib/utils/stockPolicyCache';
import { selectedBranch } from '$lib/stores/selectedBranch.svelte';
import {
	applyQuoteToCart,
	buildCheckoutItems,
	hasOfflinePriceTokens,
	parseCheckoutResponse,
	parseQuoteResponse
} from '$lib/utils/posCheckout';
import {
	isStrictStockEnforcement,
	isProductOutOfStock,
	getProductStockAvailability
} from '$lib/services/stockAlertService';
import type { ReceiptSettings } from '$lib/types/laporan';
import type { ReceiptSnapshot } from '$lib/utils/receiptSnapshot';
import type { TokoSession } from '$lib/types/store';
import type { CartItem } from '$lib/types/cart';
import type { NotifModalType } from '$lib/types';

import { getKioskPos, kioskPosCartKey } from '$lib/services/kioskPosSession';
import {
	kioskPaymentLines,
	payKiosk,
	readPendingKioskPayment
} from '$lib/services/kioskPosPayment';

export function createBayarState() {
	const kiosk = getKioskPos();
	const cartStore = kiosk?.cart ?? posCart;
	let pendingKiosk = $state(false);
	let pendingKioskOffline = $state(false);
	let pendingKioskReview = $state(false);
	let legacyDraft = $state(false);
	let viewedRevision: string | null = null;
	let cart = $state<CartItem[]>([]);
	let customerName = $state('');
	let paymentMethod = $state('');
	let isOffline = $state(false);
	const coordinatedOffline = $derived(Boolean(kiosk && (isOffline || kiosk.offline())));
	let showCancelModal = $state(false);
	let showCashModal = $state(false);
	let isProcessingPayment = $state(false);
	let paymentTakingLong = $state(false);
	let cashReceived = $state('');
	let showSuccessModal = $state(false);
	let isPrinting = $state(false);
	let showQrisWarning = $state(false);
	let transactionId = $state('');
	let transactionCode = $state('');
	/** Nomor antrean harian resmi; null = offline menunggu sinkron. */
	let nomorPesanan = $state<number | null>(null);
	let transactionQueuedOffline = $state(false);
	let showNotifModal = $state(false);
	let notifModalMsg = $state('');
	let notifModalType = $state<NotifModalType>('warning');
	let activeQuoteToken = $state('');
	let quoteExpiresAt = $state('');
	let quotedTotal = $state<number | null>(null);
	let committedReceipt = $state<CommittedReceipt | ReceiptSnapshot | null>(null);

	let pengaturanStruk: ReceiptSettings | null = null;
	let sesiAktif: TokoSession | null = null;

	const currentUserRole = $derived(userRole.value || '');

	const cartTotals = $derived(calculateCartTotal(cart));
	const totalQty = $derived(cartTotals.items);
	const cartTotalHarga = $derived(cartTotals.total);
	const totalHarga = $derived(quotedTotal ?? cartTotalHarga);
	const kembalian = $derived(
		committedReceipt?.change ?? (parseInt(cashReceived) || 0) - totalHarga
	);
	const formattedCashReceived = $derived(cashReceived ? formatRupiah(parseInt(cashReceived)) : '');
	const canPay = $derived(
		Boolean(
			(!coordinatedOffline || (paymentMethod === 'tunai' && kiosk?.queueReady())) &&
			paymentMethod &&
			customerName.trim() &&
			cart.length > 0 &&
			(!isOffline || paymentMethod === 'tunai' || paymentMethod === 'qris')
		)
	);

	const { cartItemKey } = cartStore;

	function notify(message: string, type: NotifModalType) {
		notifModalMsg = message;
		notifModalType = type;
		showNotifModal = true;
	}

	function showErrorNotif(message: string) {
		showToast(message, 'error');
	}

	function generateTransactionCode() {
		let lastNum = parseInt(localStorage.getItem('last_jus_id') || '0', 10);
		lastNum++;
		localStorage.setItem('last_jus_id', lastNum.toString());
		return `JUS${lastNum.toString().padStart(5, '0')}`;
	}

	async function cekSesiTokoAktif() {
		sesiAktif = await getSesiAktif();
	}

	async function fetchPengaturanStruk() {
		try {
			const data = (await transactionService.getOne(
				'pengaturan'
			)) as unknown as ReceiptSettings | null;
			if (data) {
				pengaturanStruk = data;
				localStorage.setItem('pengaturan_struk', JSON.stringify(data));
			} else {
				const local = localStorage.getItem('pengaturan_struk');
				if (local) pengaturanStruk = JSON.parse(local);
			}
		} catch {
			const local = localStorage.getItem('pengaturan_struk');
			if (local) pengaturanStruk = JSON.parse(local);
		}
	}

	function readPendingPayment() {
		if (!kiosk) return;
		try {
			const pending = readPendingKioskPayment(kiosk.session);
			pendingKiosk = pending !== null;
			pendingKioskOffline = pending?.queuedAt !== undefined;
			pendingKioskReview = Boolean(pending?.review);
		} catch {
			pendingKiosk = true;
			pendingKioskOffline = false;
			pendingKioskReview = false;
		}
	}

	function init() {
		cart = [...cartStore.items];
		viewedRevision = cartStore.revision;
		if (kiosk) {
			readPendingPayment();
			return;
		}
		transactionId = crypto.randomUUID();
		transactionCode = generateTransactionCode();
		nomorPesanan = null;
		cekSesiTokoAktif();
		fetchPengaturanStruk();
	}

	function clearCartStorage(): void {
		cart = [];
		cartStore.clearCart();
	}

	function handleCancel() {
		showCancelModal = true;
	}
	function confirmCancel() {
		showCancelModal = false;
		const session = kiosk?.session;
		if (
			!session ||
			(session.shiftStatus.state === 'open' &&
				matchesStoredCart(
					kioskPosCartKey(session.branch, session.userId, session.shiftStatus.id),
					cart,
					viewedRevision
				))
		)
			clearCartStorage();
		goto('/pos');
	}
	function closeModal() {
		showCancelModal = false;
	}

	function prepareLocalPrice(): 'ready' | 'failed' {
		setOffline(true);
		if (hasOfflinePriceTokens(cart, localStorage.getItem('pos_catalog_expires_at'))) return 'ready';
		showErrorNotif('Katalog harga offline tidak valid atau kedaluwarsa. Hubungkan perangkat.');
		return 'failed';
	}

	async function prepareOnlineQuote(): Promise<'ready' | 'changed' | 'failed'> {
		const previousTotal = cartTotalHarga;
		try {
			const response = await fetchWithCsrfRetry('/api/pos/quote', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ items: buildCheckoutItems(cart) })
			}).catch((error: unknown) => {
				// Wi-Fi dapat tersambung tanpa akses internet; navigator.onLine bukan bukti server bisa dijangkau.
				if (error instanceof TypeError) return null;
				throw error;
			});
			if (
				!response ||
				(response.status === 503 && response.headers.get('x-pos-defer') === 'd1-daily-limit')
			) {
				return prepareLocalPrice();
			}
			if (!response.ok) {
				throw new Error(await parseApiError(response, `Quote gagal: HTTP ${response.status}`));
			}
			const quote = parseQuoteResponse(await response.json(), cart.length);
			cart = applyQuoteToCart(cart, quote);
			posCart.items = cart;
			activeQuoteToken = quote.quote_token;
			quoteExpiresAt = quote.expires_at;
			quotedTotal = quote.total_amount;
			committedReceipt = null;

			if (previousTotal !== quote.total_amount) {
				notify(
					`Harga berubah menjadi Rp ${formatRupiah(quote.total_amount)}. Periksa ulang pesanan lalu konfirmasi kembali.`,
					'warning'
				);
				return 'changed';
			}
			return 'ready';
		} catch (error) {
			activeQuoteToken = '';
			quoteExpiresAt = '';
			quotedTotal = null;
			showErrorNotif(ErrorHandler.extractErrorMessage(error));
			return 'failed';
		}
	}

	async function handleBayar() {
		if (kiosk) {
			if (
				kiosk.session.shiftStatus.state !== 'open' ||
				(coordinatedOffline && (paymentMethod !== 'tunai' || !kiosk.queueReady()))
			) {
				notify(
					'Pastikan toko buka dan HP siap menerima pembayaran tunai saat tanpa koneksi.',
					'error'
				);
				return;
			}
			try {
				kioskPaymentLines(cart);
			} catch (error) {
				notify(ErrorHandler.extractErrorMessage(error), 'error');
				return;
			}
			if (paymentMethod === 'tunai') {
				showCashModal = true;
				cashReceived = '';
			} else {
				showQrisWarning = true;
			}
			return;
		}
		if (
			isStrictStockEnforcement() &&
			readCachedStockPolicy(selectedBranch.value)?.mode !== 'ignored'
		) {
			try {
				const catalog = await productService.getPosCatalog();
				for (const item of cart) {
					const avail = getProductStockAvailability(
						item.product,
						item.porsi || 'reguler',
						catalog.ingredients || [],
						catalog.recipes || []
					);
					if (avail.isOutOfStock) {
						showErrorNotif(
							`Stok menu "${item.product.nama}" habis (${avail.limitingReason || 'bahan baku tidak cukup'}). Transaksi tidak dapat dilanjutkan.`
						);
						return;
					}
				}
			} catch {
				const outOfStockItem = cart.find((item) => isProductOutOfStock(item.product));
				if (outOfStockItem) {
					showErrorNotif(
						`Stok menu "${outOfStockItem.product.nama}" habis. Transaksi tidak dapat dilanjutkan.`
					);
					return;
				}
			}
		}
		const quoteStatus = isOffline ? prepareLocalPrice() : await prepareOnlineQuote();
		if (quoteStatus !== 'ready') return;
		if (paymentMethod === 'tunai') {
			showCashModal = true;
			cashReceived = '';
		} else {
			showQrisWarning = true;
		}
	}
	function closeQrisWarning() {
		if (!isProcessingPayment) showQrisWarning = false;
	}
	async function confirmQrisChecked() {
		if (isProcessingPayment) return;
		if (coordinatedOffline) {
			notify('QRIS memerlukan koneksi. Jangan konfirmasi pembayaran QRIS saat offline.', 'error');
			return;
		}
		if (!kiosk && (isOffline || !navigator.onLine)) {
			if (!hasOfflinePriceTokens(cart, localStorage.getItem('pos_catalog_expires_at'))) {
				showQrisWarning = false;
				showErrorNotif('Katalog harga offline tidak valid atau kedaluwarsa. Hubungkan perangkat.');
				return;
			}
		} else if (!kiosk && (!activeQuoteToken || Date.parse(quoteExpiresAt) <= Date.now())) {
			showQrisWarning = false;
			showErrorNotif('Quote harga kedaluwarsa. Konfirmasi pembayaran ulang.');
			return;
		}
		isProcessingPayment = true;
		paymentTakingLong = false;
		const timer = setTimeout(() => (paymentTakingLong = true), 8000);
		showQrisWarning = false;
		cashReceived = totalHarga.toString();
		try {
			const success = await catatTransaksiKeLaporan();
			if (success) {
				if (!kiosk) clearCartStorage();
				showSuccessModal = true;
			}
		} finally {
			clearTimeout(timer);
			isProcessingPayment = false;
			paymentTakingLong = false;
		}
	}
	function addCashTemplate(nom: number) {
		cashReceived = ((parseInt(cashReceived) || 0) + nom).toString();
	}
	function setExactCash() {
		cashReceived = (totalHarga > 0 ? totalHarga : 0).toString();
	}
	function closeCashModal() {
		if (!isProcessingPayment) showCashModal = false;
	}
	async function finishCash() {
		if (isProcessingPayment) return;
		const cashValidation = validateNumber(cashReceived, { required: true, min: totalHarga });
		if (!cashValidation.isValid) {
			showErrorNotif(`Error: ${cashValidation.errors.join(', ')}`);
			return;
		}
		if (!securityUtils.checkFormRateLimit('payment_completion')) {
			showErrorNotif('Terlalu banyak transaksi. Silakan tunggu sebentar.');
			return;
		}
		isProcessingPayment = true;
		paymentTakingLong = false;
		const timer = setTimeout(() => (paymentTakingLong = true), 8000);
		try {
			if (await catatTransaksiKeLaporan()) {
				securityUtils.logSecurityEvent('payment_completed', {
					paymentMethod,
					totalAmount: totalHarga,
					cashReceived: parseInt(cashReceived.trim()),
					change: kembalian,
					itemsCount: cart.length,
					queuedOffline: transactionQueuedOffline
				});
				if (!kiosk) clearCartStorage();
				showCashModal = false;
				showSuccessModal = true;
			}
		} finally {
			clearTimeout(timer);
			isProcessingPayment = false;
			paymentTakingLong = false;
		}
	}
	function handleKeypad(val: string | number) {
		if (val === '⌫') {
			cashReceived = cashReceived.slice(0, -1);
		} else {
			cashReceived = (cashReceived + val).replace(/^0+(?!$)/, '');
		}
	}

	async function recordKioskPayment(action: 'new' | 'retry'): Promise<boolean> {
		if (!kiosk) return false;
		try {
			const result = await payKiosk(
				kiosk.session,
				action === 'retry'
					? { action }
					: {
							action,
							cart,
							payment: paymentMethod === 'qris' ? 'qris' : 'tunai',
							cash: Number(cashReceived),
							customerName,
							offline: coordinatedOffline,
							canQueue: kiosk.queueReady,
							cartRevision: viewedRevision
						},
				clearCartStorage
			);
			if ('review' in result) {
				readPendingPayment();
				showCashModal = false;
				showToast(
					'Transaksi perlu diperiksa. Jangan tagih ulang; lihat alasannya di Kasir.',
					'warning'
				);
				await goto('/pos');
				return false;
			}
			legacyDraft = result.legacyDraft;
			transactionQueuedOffline = result.queued;
			committedReceipt = result.queued ? null : result.receipt;
			quotedTotal = result.queued ? result.total : result.receipt.total_amount;
			nomorPesanan = result.queued ? null : result.orderNumber;
			paymentMethod = result.sale.payment;
			customerName = result.queued
				? result.sale.customerName
				: (result.receipt.customer_name ?? '');
			cashReceived = String(result.queued ? result.sale.cash : result.receipt.cash_received);
			pendingKiosk = false;
			pendingKioskOffline = false;
			return true;
		} catch (error) {
			readPendingPayment();
			if (pendingKiosk) showCashModal = false;
			notify(ErrorHandler.extractErrorMessage(error), 'error');
			return false;
		}
	}

	async function retryKioskPayment() {
		if (isProcessingPayment || !pendingKiosk) return;
		isProcessingPayment = true;
		try {
			if (await recordKioskPayment('retry')) {
				showCashModal = false;
				showSuccessModal = true;
			}
		} finally {
			isProcessingPayment = false;
		}
	}

	async function catatTransaksiKeLaporan(): Promise<boolean> {
		if (kiosk) return recordKioskPayment('new');
		transactionQueuedOffline = false;
		await cekSesiTokoAktif();
		if (!cart || cart.length === 0 || totalHarga <= 0) {
			notify('Transaksi tidak valid: keranjang kosong atau total harga 0.', 'error');
			return false;
		}
		const id_sesi_toko = sesiAktif?.id || null;
		if (!id_sesi_toko && isKasirRole(currentUserRole)) {
			notify('Kasir tidak boleh melakukan transaksi saat toko tutup!', 'error');
			return false;
		}
		if (!id_sesi_toko && isOwnerRole(currentUserRole)) {
			notify(
				'PERINGATAN: Tidak ada sesi toko aktif! Transaksi akan dianggap di luar sesi dan tidak masuk ringkasan tutup toko.',
				'warning'
			);
		}
		const payment = paymentMethod === 'qris' ? 'non-tunai' : paymentMethod;
		if (!payment) {
			notify('Metode pembayaran tidak valid!', 'error');
			return false;
		}
		const requestPayload = {
			...(await prepareCheckoutNotificationOrigin()),
			idempotency_key: transactionId || crypto.randomUUID(),
			nama_pelanggan: customerName || null,
			metode_bayar: payment,
			cash_received: cashReceived ? Number(cashReceived) : null,
			items: buildCheckoutItems(cart),
			mode: 'online' as const,
			quote_token: activeQuoteToken,
			store_session_id: id_sesi_toko
		};
		if (navigator.onLine && !isOffline) {
			let deferForQuota = false;
			const attemptedAt = Date.now();
			try {
				const response = await fetchWithCsrfRetry('/api/pos/transaction', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(requestPayload)
				});
				if (!response.ok) {
					deferForQuota =
						response.status === 503 && response.headers.get('x-pos-defer') === 'd1-daily-limit';
					throw new Error(await parseApiError(response, `HTTP ${response.status}`));
				}
				const result = parseCheckoutResponse(await response.json());
				committedReceipt = result.receipt;
				quotedTotal = result.total_amount;
				nomorPesanan = result.nomor_harian ?? null;
			} catch (error) {
				if (deferForQuota || error instanceof TypeError || !navigator.onLine) {
					if (deferForQuota && !(Date.parse(quoteExpiresAt) > attemptedAt)) {
						notify('Quote kedaluwarsa. Konfirmasi ulang pembayaran.', 'error');
						return false;
					}
					try {
						await queueCurrentPosTransaction({
							...requestPayload,
							mode: 'offline_replay',
							queued_at: attemptedAt
						});
					} catch (queueError) {
						notify(ErrorHandler.extractErrorMessage(queueError), 'error');
						return false;
					}
					notify('Transaksi tersimpan lokal. Status: menunggu sinkronisasi.', 'success');
					transactionQueuedOffline = true;
					return true;
				}
				notify('Gagal mencatat transaksi: ' + ErrorHandler.extractErrorMessage(error), 'error');
				return false;
			}
			// The server has committed; persistent cache cleanup must not delay or undo success.
			void (async () => {
				try {
					await Promise.all([
						cacheOrchestrator.invalidateCacheOnChange('buku_kas'),
						cacheOrchestrator.invalidateCacheOnChange('transaksi_kasir'),
						cacheOrchestrator.invalidateCacheOnChange('bahan'),
						cacheOrchestrator.invalidateCacheOnChange('produk')
					]);
				} catch (error) {
					ErrorHandler.logError(error, 'checkout cache invalidation');
				} finally {
					refreshBus.emit('dashboard');
					refreshBus.emit('stok');
				}
			})();
		} else {
			try {
				committedReceipt = buildOfflineCommittedReceipt();
				await queueCurrentPosTransaction({
					...requestPayload,
					mode: 'offline_replay',
					quote_token: undefined,
					queued_at: Date.now()
				});
			} catch (queueError) {
				notify(ErrorHandler.extractErrorMessage(queueError), 'error');
				return false;
			}
			notify('Transaksi tersimpan lokal. Status: menunggu sinkronisasi.', 'success');
			transactionQueuedOffline = true;
		}
		return true;
	}

	function buildOfflineCommittedReceipt(): CommittedReceipt {
		return buildOfflineReceipt(cart, {
			totalAmount: totalHarga,
			totalQty,
			cashReceived: Number(cashReceived) || 0,
			paymentMethod
		});
	}

	function readQueuedStockPolicy() {
		const cached = readCachedStockPolicy(selectedBranch.value);
		return {
			epoch_token: cached?.epoch_token || undefined,
			mode: cached?.mode,
			revision: cached?.revision
		};
	}

	async function queueCurrentPosTransaction(request: Record<string, unknown>): Promise<void> {
		if (!committedReceipt) {
			committedReceipt = buildOfflineCommittedReceipt();
		}
		const queuedPolicy = readQueuedStockPolicy();
		// IndexedDB structured cloning cannot persist Svelte's reactive receipt proxies.
		await addPendingTransaction(
			$state.snapshot({
				type: 'pos_transaction',
				request: {
					...request,
					stock_policy_epoch_token: queuedPolicy.epoch_token ?? undefined,
					stock_policy_mode_at_queue: queuedPolicy.mode ?? undefined,
					stock_policy_revision_at_queue: queuedPolicy.revision ?? undefined
				},
				receipt: committedReceipt,
				summary: {
					transaction_code: transactionCode,
					total_amount: totalHarga,
					jumlah_item: totalQty,
					created_at: new Date().toISOString()
				}
			})
		);
	}

	function closeNotifModal() {
		showNotifModal = false;
	}

	async function printStrukViaEscPosService() {
		if (isPrinting) return;
		isPrinting = true;
		try {
			await printReceiptUnified(
				buildSaleReceiptPrint({
					receipt: committedReceipt,
					cart,
					settings: pengaturanStruk,
					nomorHarian: nomorPesanan,
					customerName,
					total: totalHarga,
					paymentMethod,
					cashReceived: parseInt(cashReceived) || 0,
					change: kembalian,
					queuedOffline: transactionQueuedOffline
				})
			);
			showToast('Perintah cetak terkirim. Periksa hasil pada printer.', 'success');
		} catch (error) {
			showToast(
				error instanceof Error ? error.message : 'Gagal mengirim struk ke printer.',
				'error'
			);
		} finally {
			isPrinting = false;
		}
	}

	function handleAddCashTemplate(t: number) {
		addCashTemplate(t);
	}
	function handleSetExactCash() {
		setExactCash();
	}
	function handleKeypadButton(key: string | number) {
		if (key === 'C') cashReceived = '';
		else handleKeypad(key);
	}
	function handleSetPaymentMethod(id: string) {
		if ((coordinatedOffline && id !== 'tunai') || (isOffline && id !== 'tunai' && id !== 'qris')) {
			showErrorNotif('Metode pembayaran tidak tersedia saat offline.');
			return;
		}
		paymentMethod = id;
	}
	function handleBackToKasir() {
		showSuccessModal = false;
		if (!kiosk) clearCartStorage();
		goto('/pos');
	}
	function handleGoToAntrean() {
		showSuccessModal = false;
		clearCartStorage();
		goto('/antrean');
	}
	function setOffline(value: boolean) {
		isOffline = value;
		if (isOffline) {
			activeQuoteToken = '';
			quoteExpiresAt = '';
			quotedTotal = null;
			if (paymentMethod && paymentMethod !== 'tunai' && paymentMethod !== 'qris')
				paymentMethod = 'tunai';
		}
	}

	return {
		kiosk: Boolean(kiosk),
		get pendingKiosk() {
			return pendingKiosk;
		},
		get pendingKioskReview() {
			return pendingKioskReview;
		},
		get legacyDraft() {
			return legacyDraft;
		},
		get pendingKioskOffline() {
			return pendingKioskOffline;
		},
		get canQueueKiosk() {
			return kiosk?.queueReady() ?? false;
		},
		retryKioskPayment,
		get cart() {
			return cart;
		},
		set cart(v) {
			cart = v;
		},
		get customerName() {
			return customerName;
		},
		set customerName(v) {
			customerName = v;
		},
		get paymentMethod() {
			return paymentMethod;
		},
		set paymentMethod(v) {
			paymentMethod = v;
		},
		get isOffline() {
			return isOffline || coordinatedOffline;
		},
		set isOffline(v) {
			isOffline = v;
		},
		get showCancelModal() {
			return showCancelModal;
		},
		get showCashModal() {
			return showCashModal;
		},
		get isProcessingPayment() {
			return isProcessingPayment;
		},
		get paymentTakingLong() {
			return paymentTakingLong;
		},
		get cashReceived() {
			return cashReceived;
		},
		set cashReceived(v) {
			cashReceived = v;
		},
		get showSuccessModal() {
			return showSuccessModal;
		},
		get isPrinting() {
			return isPrinting;
		},
		get showQrisWarning() {
			return showQrisWarning;
		},
		get nomorPesanan() {
			return nomorPesanan;
		},
		get transactionQueuedOffline() {
			return transactionQueuedOffline;
		},
		get showNotifModal() {
			return showNotifModal;
		},
		set showNotifModal(v) {
			showNotifModal = v;
		},
		get notifModalMsg() {
			return notifModalMsg;
		},
		get notifModalType() {
			return notifModalType;
		},
		get currentUserRole() {
			return currentUserRole;
		},
		get totalQty() {
			return totalQty;
		},
		get totalHarga() {
			return totalHarga;
		},
		get kembalian() {
			return kembalian;
		},
		get formattedCashReceived() {
			return formattedCashReceived;
		},
		get canPay() {
			return canPay;
		},
		cartItemKey,
		init,
		setOffline,
		cekSesiTokoAktif,
		fetchPengaturanStruk,
		handleCancel,
		confirmCancel,
		closeModal,
		handleBayar,
		closeQrisWarning,
		confirmQrisChecked,
		addCashTemplate,
		closeCashModal,
		finishCash,
		handleKeypad,
		closeNotifModal,
		printStrukViaEscPosService,
		handleAddCashTemplate,
		handleSetExactCash,
		setExactCash,
		handleKeypadButton,
		handleSetPaymentMethod,
		handleBackToKasir,
		handleGoToAntrean
	};
}
