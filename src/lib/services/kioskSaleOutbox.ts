import { del, get, set, update } from 'idb-keyval';
import { pendingTransactionStore } from '$lib/utils/idbStores';
import { classifySyncFailure, getRetryDelayMs } from '$lib/utils/offlineQueue';
import { fetchWithCsrfRetry } from '$lib/utils/csrf';
import { parseApiError } from '$lib/utils/errorHandling';
import { decodeReceiptSnapshot, type ReceiptSnapshot } from '$lib/utils/receiptSnapshot';

export interface KioskSaleScope {
	branch: string;
	userId: string;
}

export interface KioskSaleIntent {
	id: string;
	shiftId: string;
	payment: 'tunai' | 'qris';
	cash: number;
	qrisConfirmed: boolean;
	lines: Array<{
		productId: string;
		qty: number;
		unitPrice: number;
		portion: 'reguler' | 'jumbo';
		addOnIds: string[];
	}>;
}

interface KioskPendingSale {
	sale: KioskSaleIntent;
	attempts: number;
	retryAt: number;
	review: string | null;
}

// A separate key prevents older app releases from replaying these rows as legacy D1 sales.
const MAX_KIOSK_SALES = 1_000;
const keyFor = (scope: KioskSaleScope) =>
	`kiosk-sales-v1:${JSON.stringify([scope.branch, scope.userId])}`;

export async function enqueueKioskSale(scope: KioskSaleScope, sale: KioskSaleIntent) {
	await update<KioskPendingSale[]>(
		keyFor(scope),
		(current) => {
			const rows = current ?? [];
			const prior = rows.find((entry) => entry.sale.id === sale.id);
			if (prior) {
				if (JSON.stringify(prior.sale) !== JSON.stringify(sale))
					throw new Error('ID penjualan sudah dipakai untuk transaksi lain.');
				return rows;
			}
			if (rows.length >= MAX_KIOSK_SALES)
				throw new Error(
					'Antrean di HP penuh. Sinkronkan penjualan sebelum menerima pembayaran baru.'
				);
			return [...rows, { sale, attempts: 0, retryAt: 0, review: null }];
		},
		pendingTransactionStore
	);
}

export async function getQueuedKioskSales(scope: KioskSaleScope) {
	return (await get<KioskPendingSale[]>(keyFor(scope), pendingTransactionStore)) ?? [];
}

export function isKioskQueueFull(count: number): boolean {
	return count >= MAX_KIOSK_SALES;
}

export async function verifyKioskQueueStorage(): Promise<boolean> {
	// An interrupted probe cannot become a queued sale or overwrite another tab's probe.
	const key = 'kiosk-storage-probe:' + crypto.randomUUID();
	try {
		await set(key, key, pendingTransactionStore);
		return (await get(key, pendingTransactionStore)) === key;
	} catch {
		return false;
	} finally {
		await del(key, pendingTransactionStore).catch(() => undefined);
	}
}

export interface KioskConfirmedSale {
	receipt: ReceiptSnapshot;
	receiptId: string;
	orderNumber: number;
}

type DeliveryResult = KioskConfirmedSale | { status: number; message: string };

async function send(scope: KioskSaleScope, sale: KioskSaleIntent): Promise<DeliveryResult> {
	const response = await fetchWithCsrfRetry('/api/pos/kiosk', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ expectedBranch: scope.branch, expectedUserId: scope.userId, sale }),
		signal: AbortSignal.timeout(10_000)
	});
	if (!response.ok) {
		const message = await parseApiError(response, 'Penjualan belum dapat disinkronkan.');
		return { status: response.status, message } as const;
	}
	const data: unknown = await response.json();
	if (
		!data ||
		typeof data !== 'object' ||
		!('receiptId' in data) ||
		data.receiptId !== sale.id ||
		!('orderNumber' in data) ||
		typeof data.orderNumber !== 'number' ||
		!Number.isSafeInteger(data.orderNumber) ||
		data.orderNumber <= 0 ||
		!('receipt' in data)
	)
		throw new Error('Struk belum terkonfirmasi.');
	const receipt = decodeReceiptSnapshot(data.receipt);
	if (!receipt) throw new Error('Struk belum terkonfirmasi.');
	return { receipt, receiptId: sale.id, orderNumber: data.orderNumber } as const;
}

const flights = new Map<string, Promise<Map<string, KioskConfirmedSale>>>();

async function drain(scope: KioskSaleScope) {
	const confirmed = new Map<string, KioskConfirmedSale>();
	const key = keyFor(scope);
	for (const entry of await getQueuedKioskSales(scope)) {
		if (!navigator.onLine) break;
		if (entry.review || entry.retryAt > Date.now()) continue;
		let result: DeliveryResult;
		try {
			result = await send(scope, entry.sale);
		} catch {
			// A timeout or malformed response is not proof that the server failed to commit.
			result = { status: 503, message: 'Penjualan belum terkonfirmasi.' };
		}
		if ('receiptId' in result) {
			await update<KioskPendingSale[]>(
				key,
				(rows) => (rows ?? []).filter((row) => row.sale.id !== entry.sale.id),
				pendingTransactionStore
			);
			confirmed.set(entry.sale.id, result);
		} else {
			const review = classifySyncFailure(result.status) === 'conflict' ? result.message : null;
			await update<KioskPendingSale[]>(
				key,
				(rows) =>
					(rows ?? []).map((row) => {
						if (row.sale.id !== entry.sale.id || row.review) return row;
						const attempts = row.attempts + 1;
						return { ...row, attempts, review, retryAt: Date.now() + getRetryDelayMs(attempts) };
					}),
				pendingTransactionStore
			);
			if (!review) break;
		}
	}
	return confirmed;
}

export function syncKioskSales(scope: KioskSaleScope) {
	const key = keyFor(scope);
	const ongoing = flights.get(key);
	if (ongoing) return ongoing;
	const flight = drain(scope).finally(() => flights.delete(key));
	flights.set(key, flight);
	return flight;
}
