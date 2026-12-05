/**
 * Helper struk pembayaran POS: kode transaksi lokal, pemuatan pengaturan struk
 * dengan fallback `localStorage`, dan pengiriman cetak lewat `printerEngine`.
 */

import { transactionService } from '$lib/services/transactionService';
import { printReceiptUnified } from '$lib/services/printerEngine';
import { showToast } from '$lib/stores/toastState.svelte';
import { buildSaleReceiptPrint, type CommittedReceipt } from '$lib/utils/saleReceipt';
import type { ReceiptSnapshot } from '$lib/utils/receiptSnapshot';
import type { ReceiptSettings } from '$lib/types/laporan';
import type { CartItem } from '$lib/types/cart';

export interface BayarReceiptPrintParams {
	receipt: CommittedReceipt | ReceiptSnapshot | null;
	cart: CartItem[];
	settings: ReceiptSettings | null;
	nomorHarian: number | null;
	customerName: string;
	total: number;
	paymentMethod: string;
	cashReceived: number;
	change: number;
	queuedOffline: boolean;
}

export function generateTransactionCode(): string {
	let lastNum = parseInt(localStorage.getItem('last_jus_id') || '0', 10);
	lastNum++;
	localStorage.setItem('last_jus_id', lastNum.toString());
	return `JUS${lastNum.toString().padStart(5, '0')}`;
}

export async function loadReceiptSettings(): Promise<ReceiptSettings | null> {
	try {
		const data = (await transactionService.getOne(
			'pengaturan'
		)) as unknown as ReceiptSettings | null;
		if (data) {
			localStorage.setItem('pengaturan_struk', JSON.stringify(data));
			return data;
		}
		const local = localStorage.getItem('pengaturan_struk');
		return local ? (JSON.parse(local) as ReceiptSettings) : null;
	} catch {
		const local = localStorage.getItem('pengaturan_struk');
		return local ? (JSON.parse(local) as ReceiptSettings) : null;
	}
}

export async function printBayarReceipt(params: BayarReceiptPrintParams): Promise<void> {
	try {
		await printReceiptUnified(buildSaleReceiptPrint(params));
		showToast('Perintah cetak terkirim. Periksa hasil pada printer.', 'success');
	} catch (error) {
		showToast(error instanceof Error ? error.message : 'Gagal mengirim struk ke printer.', 'error');
	}
}
