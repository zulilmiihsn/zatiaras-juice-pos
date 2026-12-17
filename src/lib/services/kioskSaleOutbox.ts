import { loadStatusIntents } from '$lib/utils/orderQueueLocal';
import { kioskItemNames } from '$lib/utils/productionOrders';
import type { KioskPosSession } from './kioskPosSession';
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
	customerName: string;
	qrisConfirmed: boolean;
	lines: Array<{
		productId?: string;
		customName?: string;
		qty: number;
		unitPrice: number;
		portion: 'reguler' | 'jumbo';
		addOnIds: string[];
		gula?: string;
		es?: string;
		catatan?: string;
	}>;
}

export interface KioskPendingSale {
	sale: KioskSaleIntent;
	queuedAt: number;
	attempts: number;
	retryAt: number;
	review: string | null;
	itemNames?: ReturnType<typeof kioskItemNames>;
}

// A separate key stops legacy replay from sending these sales to the D1 writer.
const MAX_SALES = 1000;
const keyFor = (scope: KioskSaleScope) =>
	`kiosk-sales-v1:${JSON.stringify([scope.branch, scope.userId])}`;

export function readKioskSales(scope: KioskSaleScope) {
	return get<KioskPendingSale[]>(keyFor(scope), pendingTransactionStore).then((rows) => rows ?? []);
}

export async function queueKioskSale(
	scope: KioskSaleScope,
	sale: KioskSaleIntent,
	queuedAt: number,
	products?: KioskPosSession['products']
) {
	if (sale.payment !== 'tunai' && sale.payment !== 'qris')
		throw new Error('Metode pembayaran offline tidak didukung.');
	if (sale.payment === 'qris' && !sale.qrisConfirmed)
		throw new Error('Periksa pembayaran QRIS sebelum menyimpan transaksi.');
	return storeKioskSale(scope, sale, queuedAt, null, products && kioskItemNames(sale, products));
}

/** Review rows are evidence, not payable intents. The sync loop never submits them. */
export function storeKioskSaleForReview(
	scope: KioskSaleScope,
	sale: KioskSaleIntent,
	reason: string
) {
	return storeKioskSale(scope, sale, Date.now(), reason);
}

async function storeKioskSale(
	scope: KioskSaleScope,
	sale: KioskSaleIntent,
	queuedAt: number,
	review: string | null,
	itemNames?: KioskPendingSale['itemNames']
) {
	await update<KioskPendingSale[]>(
		keyFor(scope),
		(previous) => {
			const rows = previous ?? [];
			const prior = rows.find((row) => row.sale.id === sale.id);
			if (prior) {
				if (JSON.stringify(prior.sale) !== JSON.stringify(sale))
					throw new Error('Data penjualan tersimpan tidak cocok.');
				if (review && !prior.review)
					return rows.map((row) => (row === prior ? { ...row, review } : row));
				return rows;
			}
			if (rows.length >= MAX_SALES)
				throw new Error('Antrean di HP penuh. Sambungkan internet untuk sinkronisasi.');
			return [...rows, { sale, queuedAt, attempts: 0, retryAt: 0, review, itemNames }];
		},
		pendingTransactionStore
	);
}

export async function probeKioskOutbox() {
	const key = 'kiosk-outbox-probe:' + crypto.randomUUID();
	try {
		await set(key, true, pendingTransactionStore);
		return (await get(key, pendingTransactionStore)) === true;
	} catch {
		return false;
	} finally {
		await del(key, pendingTransactionStore).catch(() => undefined);
	}
}

type Delivery =
	| { ok: true; receipt: ReceiptSnapshot; orderNumber: number }
	| { ok: false; status: number; message: string; coordinatorRejected: boolean };

export async function deliverKioskSale(
	scope: KioskSaleScope,
	sale: KioskSaleIntent,
	prepared = false
): Promise<Delivery> {
	const response = await fetchWithCsrfRetry('/api/pos/kiosk', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			expectedBranch: scope.branch,
			expectedUserId: scope.userId,
			sale,
			...(prepared ? { prepared } : {})
		}),
		signal: AbortSignal.timeout(15000)
	});
	if (!response.ok)
		return {
			ok: false,
			status: response.status,
			coordinatorRejected:
				response.status === 409 && response.headers.get('X-Zpos-Rejected-Sale') === sale.id,
			message: await parseApiError(response, 'Pembayaran belum terkonfirmasi.')
		};
	const result = await response.json();
	const receipt = decodeReceiptSnapshot(result?.receipt);
	if (
		!receipt ||
		result.receiptId !== sale.id ||
		!Number.isSafeInteger(result.orderNumber) ||
		result.orderNumber <= 0
	)
		throw new Error('Struk belum terkonfirmasi. Ulangi pembayaran yang sama.');
	return { ok: true, receipt, orderNumber: Number(result.orderNumber) };
}

export async function syncKioskSales(scope: KioskSaleScope, stillCurrent: () => boolean) {
	if (!navigator.locks) return;
	const key = keyFor(scope);
	await navigator.locks.request(`sync:${key}`, { ifAvailable: true }, async (lock) => {
		if (!lock) return;
		for (const entry of await readKioskSales(scope)) {
			if (!navigator.onLine || !stillCurrent()) break;
			if (entry.review) continue;
			if (entry.retryAt > Date.now()) break;
			// Attach completion to the first publication. A concurrent change or a lost reply
			// is reconciled by the independent, idempotent status replay after confirmation.
			const prepared = await loadStatusIntents(scope.branch)
				.then((intents) =>
					intents.some(
						(i) =>
							i.userId === scope.userId &&
							i.idempotency_key === 'kiosk:' + entry.sale.id &&
							i.card?.production === 'device' &&
							i.target === 'done'
					)
				)
				.catch(() => false);
			if (!stillCurrent() || !navigator.onLine) break;
			const outcome = await deliverKioskSale(scope, entry.sale, prepared).catch(() => ({
				ok: false as const,
				status: 503,
				message: 'Penjualan belum terkonfirmasi.'
			}));
			if (!stillCurrent()) break;
			if (outcome.ok) {
				await update<KioskPendingSale[]>(
					key,
					(rows) => (rows ?? []).filter((row) => row.sale.id !== entry.sale.id),
					pendingTransactionStore
				);
				window.dispatchEvent(new Event('kiosk-sale-delivered'));
				continue;
			}
			const review = classifySyncFailure(outcome.status) === 'conflict' ? outcome.message : null;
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
			window.dispatchEvent(new Event('kiosk-review-changed'));
		}
	});
}
