/**
 * Eksekusi submit pembayaran POS: validasi sesi/peran, commit online ke server,
 * fallback antrean offline IndexedDB (termasuk jeda awal saat kuota D1 habis),
 * dan invalidasi cache pasca-commit.
 */

import { isKasirRole, isOwnerRole } from '$lib/utils/roles';
import { addPendingTransaction } from '$lib/utils/offline';
import { ErrorHandler, parseApiError } from '$lib/utils/errorHandling';
import { cacheOrchestrator } from '$lib/utils/cacheOrchestrator';
import { refreshBus } from '$lib/utils/refreshBus';
import { fetchWithCsrfRetry } from '$lib/utils/csrf';
import { readCachedStockPolicy } from '$lib/utils/stockPolicyCache';
import { validateNumber } from '$lib/utils/validation';
import { securityUtils } from '$lib/utils/security';
import { buildCheckoutItems, parseCheckoutResponse } from '$lib/utils/posCheckout';
import { buildOfflineReceipt, type CommittedReceipt } from '$lib/utils/saleReceipt';
import type { ReceiptSnapshot } from '$lib/utils/receiptSnapshot';
import { prepareCheckoutNotificationOrigin } from '$lib/services/orderNotificationService';
import type { CartItem } from '$lib/types/cart';
import type { TokoSession } from '$lib/types/store';
import type { NotifModalType } from '$lib/types';

/** Jeda awal sebelum sinkron latar mencoba ulang transaksi yang tertunda akibat kuota D1. */
export const D1_QUOTA_INITIAL_RETRY_DELAY_MS = 3_000;

export interface CheckoutSubmitInput {
	cart: CartItem[];
	totalHarga: number;
	totalQty: number;
	cashReceived: string;
	paymentMethod: string;
	customerName: string;
	transactionId: string;
	transactionCode: string;
	activeQuoteToken: string;
	quoteExpiresAt: string;
	isOffline: boolean;
	currentUserRole: string;
	sesiAktif: TokoSession | null;
	branchId: string;
	existingReceipt: CommittedReceipt | ReceiptSnapshot | null;
	snapshot: (value: unknown) => unknown;
	notify: (message: string, type: NotifModalType) => void;
}

export type CheckoutSubmitResult =
	| {
			ok: true;
			queuedOffline: false;
			receipt: CommittedReceipt | ReceiptSnapshot;
			quotedTotal: number;
			nomorPesanan: number | null;
	  }
	| {
			ok: true;
			queuedOffline: true;
			receipt: CommittedReceipt | ReceiptSnapshot;
	  }
	| {
			ok: false;
			receipt?: CommittedReceipt | ReceiptSnapshot;
	  };

function invalidatePostCheckoutCaches(): void {
	// Server sudah commit; pembersihan cache tidak boleh menunda atau membatalkan sukses.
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
}

function buildOfflineCommittedReceipt(input: CheckoutSubmitInput): CommittedReceipt {
	return buildOfflineReceipt(input.cart, {
		totalAmount: input.totalHarga,
		totalQty: input.totalQty,
		cashReceived: Number(input.cashReceived) || 0,
		paymentMethod: input.paymentMethod
	});
}

function readQueuedStockPolicy(branchId: string) {
	const cached = readCachedStockPolicy(branchId);
	return {
		epoch_token: cached?.epoch_token || undefined,
		mode: cached?.mode,
		revision: cached?.revision
	};
}

async function queueOfflinePosTransaction(
	input: CheckoutSubmitInput,
	request: Record<string, unknown>,
	receipt: CommittedReceipt | ReceiptSnapshot,
	nextAttemptAt?: number
): Promise<void> {
	const queuedPolicy = readQueuedStockPolicy(input.branchId);
	// Structured clone IndexedDB tidak dapat menyimpan proxy reaktif Svelte.
	await addPendingTransaction(
		input.snapshot({
			type: 'pos_transaction',
			...(nextAttemptAt !== undefined ? { next_attempt_at: nextAttemptAt } : {}),
			request: {
				...request,
				stock_policy_epoch_token: queuedPolicy.epoch_token ?? undefined,
				stock_policy_mode_at_queue: queuedPolicy.mode ?? undefined,
				stock_policy_revision_at_queue: queuedPolicy.revision ?? undefined
			},
			receipt,
			summary: {
				transaction_code: input.transactionCode,
				total_amount: input.totalHarga,
				jumlah_item: input.totalQty,
				created_at: new Date().toISOString()
			}
		})
	);
}

export async function submitPosTransaction(
	input: CheckoutSubmitInput
): Promise<CheckoutSubmitResult> {
	if (!input.cart || input.cart.length === 0 || input.totalHarga <= 0) {
		input.notify('Transaksi tidak valid: keranjang kosong atau total harga 0.', 'error');
		return { ok: false };
	}
	const id_sesi_toko = input.sesiAktif?.id || null;
	if (!id_sesi_toko && isKasirRole(input.currentUserRole)) {
		input.notify('Kasir tidak boleh melakukan transaksi saat toko tutup!', 'error');
		return { ok: false };
	}
	if (!id_sesi_toko && isOwnerRole(input.currentUserRole)) {
		input.notify(
			'PERINGATAN: Tidak ada sesi toko aktif! Transaksi akan dianggap di luar sesi dan tidak masuk ringkasan tutup toko.',
			'warning'
		);
	}
	const payment = input.paymentMethod === 'qris' ? 'non-tunai' : input.paymentMethod;
	if (!payment) {
		input.notify('Metode pembayaran tidak valid!', 'error');
		return { ok: false };
	}

	const requestPayload = {
		...(await prepareCheckoutNotificationOrigin()),
		idempotency_key: input.transactionId || crypto.randomUUID(),
		nama_pelanggan: input.customerName || null,
		metode_bayar: payment,
		cash_received: input.cashReceived ? Number(input.cashReceived) : null,
		items: buildCheckoutItems(input.cart),
		mode: 'online' as const,
		quote_token: input.activeQuoteToken,
		store_session_id: id_sesi_toko
	};

	if (navigator.onLine && !input.isOffline) {
		let deferForQuota = false;
		let quotaRetryDelayMs = D1_QUOTA_INITIAL_RETRY_DELAY_MS;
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
				if (deferForQuota) {
					const retryAfterSec = Number(response.headers.get('retry-after'));
					if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
						quotaRetryDelayMs = Math.min(60_000, retryAfterSec * 1_000);
					}
				}
				throw new Error(await parseApiError(response, `HTTP ${response.status}`));
			}
			const result = parseCheckoutResponse(await response.json());
			invalidatePostCheckoutCaches();
			return {
				ok: true,
				queuedOffline: false,
				receipt: result.receipt,
				quotedTotal: result.total_amount,
				nomorPesanan: result.nomor_harian ?? null
			};
		} catch (error) {
			if (deferForQuota || error instanceof TypeError || !navigator.onLine) {
				if (deferForQuota && !(Date.parse(input.quoteExpiresAt) > attemptedAt)) {
					input.notify('Quote kedaluwarsa. Konfirmasi ulang pembayaran.', 'error');
					return { ok: false };
				}
				const offlineReceipt = input.existingReceipt ?? buildOfflineCommittedReceipt(input);
				try {
					await queueOfflinePosTransaction(
						input,
						{
							...requestPayload,
							mode: 'offline_replay',
							queued_at: attemptedAt
						},
						offlineReceipt,
						deferForQuota ? attemptedAt + quotaRetryDelayMs : undefined
					);
				} catch (queueError) {
					input.notify(ErrorHandler.extractErrorMessage(queueError), 'error');
					return { ok: false, receipt: offlineReceipt };
				}
				input.notify('Transaksi tersimpan lokal. Status: menunggu sinkronisasi.', 'success');
				return { ok: true, queuedOffline: true, receipt: offlineReceipt };
			}
			input.notify('Gagal mencatat transaksi: ' + ErrorHandler.extractErrorMessage(error), 'error');
			return { ok: false };
		}
	}

	const offlineReceipt = buildOfflineCommittedReceipt(input);
	try {
		await queueOfflinePosTransaction(
			input,
			{
				...requestPayload,
				mode: 'offline_replay',
				quote_token: undefined,
				queued_at: Date.now()
			},
			offlineReceipt
		);
	} catch (queueError) {
		input.notify(ErrorHandler.extractErrorMessage(queueError), 'error');
		return { ok: false, receipt: offlineReceipt };
	}
	input.notify('Transaksi tersimpan lokal. Status: menunggu sinkronisasi.', 'success');
	return { ok: true, queuedOffline: true, receipt: offlineReceipt };
}

export function validateCashCompletion(cashReceived: string, totalHarga: number): string | null {
	const cashValidation = validateNumber(cashReceived, { required: true, min: totalHarga });
	if (!cashValidation.isValid) {
		return `Error: ${cashValidation.errors.join(', ')}`;
	}
	if (!securityUtils.checkFormRateLimit('payment_completion')) {
		return 'Terlalu banyak transaksi. Silakan tunggu sebentar.';
	}
	return null;
}

export function logCashPaymentCompleted(details: {
	paymentMethod: string;
	totalAmount: number;
	cashReceived: string;
	change: number;
	itemsCount: number;
	queuedOffline: boolean;
}): void {
	securityUtils.logSecurityEvent('payment_completed', {
		paymentMethod: details.paymentMethod,
		totalAmount: details.totalAmount,
		cashReceived: parseInt(details.cashReceived.trim()),
		change: details.change,
		itemsCount: details.itemsCount,
		queuedOffline: details.queuedOffline
	});
}
