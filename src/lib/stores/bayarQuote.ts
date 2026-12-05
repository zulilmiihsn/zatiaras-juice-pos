/**
 * Helper quote dan kalkulasi pembayaran POS: hitung total keranjang, kunci item,
 * cek stok ketat, permintaan `/api/pos/quote`, validasi katalog offline, dan keypad tunai.
 */

import { buildCartItemKey } from '$lib/utils/cartKey';
import { formatRupiah } from '$lib/utils/currency';
import { fetchWithCsrfRetry } from '$lib/utils/csrf';
import { ErrorHandler, parseApiError } from '$lib/utils/errorHandling';
import {
	applyQuoteToCart,
	buildCheckoutItems,
	hasOfflinePriceTokens,
	parseQuoteResponse
} from '$lib/utils/posCheckout';
import { readCachedStockPolicy } from '$lib/utils/stockPolicyCache';
import { productService } from '$lib/services/productService';
import {
	getProductStockAvailability,
	isProductOutOfStock,
	isStrictStockEnforcement
} from '$lib/services/stockAlertService';
import type { CartItem } from '$lib/types/cart';

export const OFFLINE_CATALOG_EXPIRED_MESSAGE =
	'Katalog harga offline tidak valid atau kedaluwarsa. Hubungkan perangkat.';

export type OnlineQuoteOutcome =
	| { status: 'fallback_offline' }
	| {
			status: 'ready' | 'changed';
			cart: CartItem[];
			quoteToken: string;
			quoteExpiresAt: string;
			quotedTotal: number;
			changedMessage?: string;
	  }
	| { status: 'failed'; errorMessage: string };

export function calculateBayarCartTotal(cart: CartItem[]): number {
	return cart.reduce((sum, item) => {
		const isJumbo = item.porsi === 'jumbo';
		const basePrice = isJumbo
			? (item.product.harga_jumbo ?? item.product.harga ?? 0)
			: (item.product.harga ?? 0);
		let itemTotal = item.jumlah * basePrice;
		if (item.addOns) {
			itemTotal += item.addOns.reduce(
				(total, addOn) => total + (addOn.harga ?? 0) * item.jumlah,
				0
			);
		}
		return sum + itemTotal;
	}, 0);
}

export function createBayarCartItemKey(item: CartItem): string {
	return buildCartItemKey({
		productId: item.product.id,
		porsi: item.porsi || 'reguler',
		addOnIds: item.addOns.map((addOn) => addOn.id),
		gula: item.gula,
		es: item.es,
		catatan: item.catatan
	});
}

export function hasValidOfflineCatalog(cart: CartItem[]): boolean {
	return hasOfflinePriceTokens(cart, localStorage.getItem('pos_catalog_expires_at'));
}

export async function checkStrictStockBeforeCheckout(
	cart: CartItem[],
	branchId: string
): Promise<string | null> {
	if (!isStrictStockEnforcement() || readCachedStockPolicy(branchId)?.mode === 'ignored') {
		return null;
	}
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
				return `Stok menu "${item.product.nama}" habis (${avail.limitingReason || 'bahan baku tidak cukup'}). Transaksi tidak dapat dilanjutkan.`;
			}
		}
	} catch {
		const outOfStockItem = cart.find((item) => isProductOutOfStock(item.product));
		if (outOfStockItem) {
			return `Stok menu "${outOfStockItem.product.nama}" habis. Transaksi tidak dapat dilanjutkan.`;
		}
	}
	return null;
}

export async function requestOnlinePosQuote(
	cart: CartItem[],
	previousTotal: number
): Promise<OnlineQuoteOutcome> {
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
			return { status: 'fallback_offline' };
		}
		if (!response.ok) {
			throw new Error(await parseApiError(response, `Quote gagal: HTTP ${response.status}`));
		}
		const quote = parseQuoteResponse(await response.json(), cart.length);
		const updatedCart = applyQuoteToCart(cart, quote);
		if (previousTotal !== quote.total_amount) {
			return {
				status: 'changed',
				cart: updatedCart,
				quoteToken: quote.quote_token,
				quoteExpiresAt: quote.expires_at,
				quotedTotal: quote.total_amount,
				changedMessage: `Harga berubah menjadi Rp ${formatRupiah(quote.total_amount)}. Periksa ulang pesanan lalu konfirmasi kembali.`
			};
		}
		return {
			status: 'ready',
			cart: updatedCart,
			quoteToken: quote.quote_token,
			quoteExpiresAt: quote.expires_at,
			quotedTotal: quote.total_amount
		};
	} catch (error) {
		return {
			status: 'failed',
			errorMessage: ErrorHandler.extractErrorMessage(error)
		};
	}
}

export function validateQrisQuoteReadiness(params: {
	cart: CartItem[];
	isOffline: boolean;
	activeQuoteToken: string;
	quoteExpiresAt: string;
}): string | null {
	if (params.isOffline || !navigator.onLine) {
		return hasValidOfflineCatalog(params.cart) ? null : OFFLINE_CATALOG_EXPIRED_MESSAGE;
	}
	if (!params.activeQuoteToken || Date.parse(params.quoteExpiresAt) <= Date.now()) {
		return 'Quote harga kedaluwarsa. Konfirmasi pembayaran ulang.';
	}
	return null;
}

export function addCashTemplateAmount(current: string, amount: number): string {
	return ((parseInt(current) || 0) + amount).toString();
}

export function applyCashKeypad(current: string, val: string | number): string {
	if (val === '⌫') return current.slice(0, -1);
	return (current + val).replace(/^0+(?!$)/, '');
}

export function applyCashKeypadButton(current: string, key: string | number): string {
	return key === 'C' ? '' : applyCashKeypad(current, key);
}
