import { get as idbGet, update as idbUpdate } from 'idb-keyval';
import { pendingTransactionStore } from '$lib/utils/idbStores';
import {
	normalizePendingTransaction,
	getPendingDedupeKey,
	isNormalizedPendingTransaction,
	type PendingFailureKind,
	type PendingTransaction
} from './offlineQueue';

import { getOfflineSessionBranch, readOfflineSessionSnapshot } from '$lib/auth/offlineSession';
export type { PendingFailureKind, PendingStatus, PendingTransaction } from './offlineQueue';

const PENDING_KEY = 'pending_transactions';
const MAX_PENDING_TRANSACTIONS = 1_000;

function notifyPendingChanged() {
	if (typeof window !== 'undefined') {
		window.dispatchEvent(new CustomEvent('pending-changed'));
	}
}

export async function addPendingTransaction(
	trx: unknown,
	branch?: string
): Promise<PendingTransaction> {
	const explicitBranch =
		typeof branch === 'string' && branch.trim()
			? branch.trim().toLowerCase()
			: typeof trx === 'object' &&
				  trx &&
				  'branch' in trx &&
				  typeof (trx as { branch?: unknown }).branch === 'string'
				? (trx as { branch: string }).branch.trim().toLowerCase()
				: getOfflineSessionBranch(readOfflineSessionSnapshot()) ||
					(typeof window !== 'undefined'
						? localStorage.getItem('selectedBranch')?.trim().toLowerCase() || undefined
						: undefined);
	const pending = normalizePendingTransaction(trx, { branch: explicitBranch });
	await idbUpdate(
		PENDING_KEY,
		(existing: PendingTransaction[] | undefined) => {
			const queue = (Array.isArray(existing) ? existing : []).map((item) =>
				normalizePendingTransaction(item)
			);
			const dedupeKey = getPendingDedupeKey(pending);
			if (dedupeKey && queue.some((item) => getPendingDedupeKey(item) === dedupeKey)) {
				return queue;
			}
			if (queue.length >= MAX_PENDING_TRANSACTIONS) {
				throw new Error(
					'Antrean offline penuh. Sinkronkan transaksi sebelum membuat transaksi baru.'
				);
			}
			return [...queue, pending];
		},
		pendingTransactionStore
	);
	notifyPendingChanged();
	return pending;
}

export async function getPendingTransactions(): Promise<PendingTransaction[]> {
	const existing = await idbGet<unknown[]>(PENDING_KEY, pendingTransactionStore);
	if (!Array.isArray(existing) || existing.length === 0) return [];

	const normalized = existing.map((item) => normalizePendingTransaction(item));
	if (existing.some((item) => !isNormalizedPendingTransaction(item))) {
		await idbUpdate(PENDING_KEY, () => normalized, pendingTransactionStore);
	}
	return normalized;
}

export async function removePendingTransaction(queueId: string): Promise<void> {
	await idbUpdate(
		PENDING_KEY,
		(existing: PendingTransaction[] | undefined) =>
			(Array.isArray(existing) ? existing : []).filter((item) => item.queue_id !== queueId),
		pendingTransactionStore
	);
	notifyPendingChanged();
}

export async function markPendingTransactionSyncing(queueId: string): Promise<void> {
	const now = Date.now();
	await idbUpdate(
		PENDING_KEY,
		(existing: PendingTransaction[] | undefined) =>
			(Array.isArray(existing) ? existing : []).map((value) => {
				const item = normalizePendingTransaction(value, { now });
				if (item.queue_id !== queueId) return item;
				return {
					...item,
					status: 'syncing' as const,
					attempt_count: item.attempt_count + 1,
					updated_at: new Date(now).toISOString(),
					last_error: null,
					failure_kind: null
				};
			}),
		pendingTransactionStore
	);
	notifyPendingChanged();
}

export async function resetPendingTransactionToPending(queueId: string): Promise<void> {
	const now = Date.now();
	await idbUpdate(
		PENDING_KEY,
		(existing: PendingTransaction[] | undefined) =>
			(Array.isArray(existing) ? existing : []).map((value) => {
				const item = normalizePendingTransaction(value, { now });
				if (item.queue_id !== queueId || item.status !== 'syncing') return item;
				return {
					...item,
					status: 'pending' as const,
					attempt_count: Math.max(0, item.attempt_count - 1),
					updated_at: new Date(now).toISOString(),
					next_attempt_at: 0
				};
			}),
		pendingTransactionStore
	);
	notifyPendingChanged();
}

export async function markPendingTransactionFailed(
	queueId: string,
	input: {
		error: string;
		failureKind: Exclude<PendingFailureKind, null>;
		nextAttemptAt: number;
	}
): Promise<void> {
	const now = Date.now();
	await idbUpdate(
		PENDING_KEY,
		(existing: PendingTransaction[] | undefined) =>
			(Array.isArray(existing) ? existing : []).map((value) => {
				const item = normalizePendingTransaction(value, { now });
				if (item.queue_id !== queueId) return item;
				return {
					...item,
					status: 'failed' as const,
					updated_at: new Date(now).toISOString(),
					next_attempt_at: input.nextAttemptAt,
					last_error: input.error.slice(0, 240),
					failure_kind: input.failureKind
				};
			}),
		pendingTransactionStore
	);
	notifyPendingChanged();
}

export async function retryFailedPendingTransactions(
	failureKinds?: Array<Exclude<PendingFailureKind, null>>
): Promise<void> {
	const branch = getOfflineSessionBranch(readOfflineSessionSnapshot());
	if (!branch) return;
	const now = Date.now();
	await idbUpdate(
		PENDING_KEY,
		(existing: PendingTransaction[] | undefined) =>
			(Array.isArray(existing) ? existing : []).map((value) => {
				if (typeof value.branch !== 'string' || value.branch.trim().toLowerCase() !== branch) {
					return value;
				}
				const item = normalizePendingTransaction(value, { now });
				if (
					item.status !== 'failed' ||
					item.branch.toLowerCase() !== branch ||
					(failureKinds && (!item.failure_kind || !failureKinds.includes(item.failure_kind)))
				) {
					return item;
				}
				return {
					...item,
					status: 'pending' as const,
					updated_at: new Date(now).toISOString(),
					next_attempt_at: 0,
					last_error: null,
					failure_kind: null
				};
			}),
		pendingTransactionStore
	);
	notifyPendingChanged();
}

export async function retryPendingTransaction(queueId: string): Promise<void> {
	const branch = getOfflineSessionBranch(readOfflineSessionSnapshot());
	if (!branch) return;
	const now = Date.now();
	await idbUpdate(
		PENDING_KEY,
		(existing: PendingTransaction[] | undefined) =>
			(Array.isArray(existing) ? existing : []).map((value) => {
				if (typeof value.branch !== 'string' || value.branch.trim().toLowerCase() !== branch) {
					return value;
				}
				const item = normalizePendingTransaction(value, { now });
				if (item.queue_id !== queueId || item.status !== 'failed') return item;
				return {
					...item,
					status: 'pending' as const,
					updated_at: new Date(now).toISOString(),
					next_attempt_at: 0,
					last_error: null,
					failure_kind: null
				};
			}),
		pendingTransactionStore
	);
	notifyPendingChanged();
}
