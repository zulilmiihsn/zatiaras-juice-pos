// ─── Offline sync ─────────────────────────────────────────────────────────────
//
// Subsistem sinkronisasi transaksi offline: replay antrian pending ke server
// (idempoten via idempotency_key), single-flight, backoff, klasifikasi gagal.
// Listener window di akhir file mendaftar otomatis saat modul pertama kali dimuat;
// pemanggil mengimpor syncPendingTransactions langsung dari sini.

import {
	getPendingTransactions,
	markPendingTransactionFailed,
	markPendingTransactionSyncing,
	removePendingTransaction,
	resetPendingTransactionToPending,
	retryFailedPendingTransactions
} from '$lib/utils/offline';
import {
	classifySyncFailure,
	getRetryDelayMs,
	nextPendingSyncAt,
	selectSyncablePendings
} from '$lib/utils/offlineQueue';
import { DataApiError, dbPost } from '$lib/services/dataApiClient';
import { parseApiError } from '$lib/utils/errorHandling';
import { fetchWithCsrfRetry } from '$lib/utils/csrf';
import { getOfflineSessionBranch, readOfflineSessionSnapshot } from '$lib/auth/offlineSession';
import { prepareCheckoutNotificationOrigin } from '$lib/services/orderNotificationService';

class PendingSyncError extends Error {
	constructor(
		message: string,
		readonly status?: number,
		readonly retryAfterMs?: number
	) {
		super(message);
		this.name = 'PendingSyncError';
	}
}

let pendingSync: {
	branch: string;
	force: boolean;
	queueIds: Set<string> | undefined;
	promise: Promise<void>;
} | null = null;
let pendingSyncTimer: ReturnType<typeof setTimeout> | null = null;

async function assertSyncResponse(response: Response, label: string): Promise<void> {
	if (response.ok) return;
	const message = await parseApiError(response, `${label}: HTTP ${response.status}`);
	const retryAfterSeconds = Number(response.headers.get('retry-after'));
	throw new PendingSyncError(
		message,
		response.status,
		Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
			? retryAfterSeconds * 1_000
			: undefined
	);
}

async function replayPendingTransaction(payload: Record<string, unknown>): Promise<boolean> {
	if (payload.type === 'pos_transaction' && payload.request) {
		const origin = await prepareCheckoutNotificationOrigin();
		const request = payload.request as Record<string, unknown>;
		const hasOrigin =
			typeof request.origin_device_id === 'string' &&
			typeof request.origin_device_token === 'string';
		const response = await fetchWithCsrfRetry('/api/pos/transaction', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(hasOrigin ? request : { ...request, ...origin })
		});
		await assertSyncResponse(response, 'Sinkronisasi transaksi POS gagal');
		return false;
	}

	const branch =
		typeof payload.queued_catat_user_id === 'string' && typeof payload.branch === 'string'
			? payload.branch
			: undefined;
	const result = await dbPost('buku_kas', 'insert', payload, undefined, branch);
	if (!result.ok) throw new PendingSyncError('Catatan belum dikonfirmasi.', 503);
	return result.pending_sync === true;
}

function schedulePendingSync(delayMs: number): void {
	if (typeof window === 'undefined' || !navigator.onLine) return;
	if (pendingSyncTimer) clearTimeout(pendingSyncTimer);
	pendingSyncTimer = setTimeout(
		() => {
			pendingSyncTimer = null;
			void syncPendingTransactions();
		},
		Math.max(250, delayMs)
	);
}

function belongsToCurrentCashier(row: Record<string, unknown>) {
	return (
		typeof row.queued_catat_user_id !== 'string' ||
		readOfflineSessionSnapshot()?.user.id === row.queued_catat_user_id
	);
}

function scheduleNextPendingSync(
	items: Awaited<ReturnType<typeof getPendingTransactions>>,
	branch: string
): void {
	const next = nextPendingSyncAt(items.filter(belongsToCurrentCashier), branch);
	if (next !== null) schedulePendingSync(next - Date.now());
}

/**
 * Pilih antrean yang boleh disinkronkan sekarang: lihat selectSyncablePendings
 * murni di $lib/utils/offlineQueue (tanpa IO, teruji unit).
 */
async function runPendingTransactionSync(
	activeBranch: string,
	force = false,
	queueIds?: ReadonlySet<string>
): Promise<void> {
	if (typeof window === 'undefined' || !navigator.onLine) return;
	const sessionBranch = getOfflineSessionBranch(readOfflineSessionSnapshot());
	if (sessionBranch !== activeBranch) return;

	const items = await getPendingTransactions();
	const pendings = selectSyncablePendings(items.filter(belongsToCurrentCashier), {
		activeBranch,
		force,
		queueIds
	});
	if (!pendings.length) {
		scheduleNextPendingSync(items, activeBranch);
		return;
	}
	let synced = 0;
	let failed = 0;
	let pendingSync = false;

	window.dispatchEvent(new CustomEvent('pending-sync-start'));
	for (const trx of pendings) {
		if (!navigator.onLine || getOfflineSessionBranch(readOfflineSessionSnapshot()) !== activeBranch)
			break;
		const { queue_id: queueId, ...payload } = trx;
		await markPendingTransactionSyncing(queueId);
		if (
			!navigator.onLine ||
			getOfflineSessionBranch(readOfflineSessionSnapshot()) !== activeBranch ||
			!belongsToCurrentCashier(trx)
		) {
			await resetPendingTransactionToPending(queueId);
			break;
		}
		try {
			const deferred = await replayPendingTransaction(payload);
			pendingSync ||= deferred;
			await removePendingTransaction(queueId);
			synced++;
		} catch (error) {
			const status =
				error instanceof PendingSyncError || error instanceof DataApiError
					? error.status
					: undefined;
			const failureKind = classifySyncFailure(status);
			const retryAfterMs =
				error instanceof PendingSyncError && error.retryAfterMs
					? error.retryAfterMs
					: getRetryDelayMs(trx.attempt_count + 1);
			const isPermanent = failureKind === 'auth' || failureKind === 'conflict';
			await markPendingTransactionFailed(queueId, {
				error: error instanceof Error ? error.message : 'Sinkronisasi transaksi gagal',
				failureKind,
				nextAttemptAt: isPermanent ? Number.MAX_SAFE_INTEGER : Date.now() + retryAfterMs
			});
			failed++;
		}
	}

	window.dispatchEvent(new CustomEvent('pending-sync-result', { detail: { synced, failed } }));
	if (synced > 0)
		window.dispatchEvent(new CustomEvent('pending-synced', { detail: { pendingSync } }));
	scheduleNextPendingSync(await getPendingTransactions(), activeBranch);
}

export async function syncPendingTransactions(
	options: { force?: boolean; queueIds?: string[]; activeBranch?: string } = {}
): Promise<void> {
	if (typeof window === 'undefined' || !navigator.onLine) return;
	const activeBranch = getOfflineSessionBranch(readOfflineSessionSnapshot());
	if (
		!activeBranch ||
		(options.activeBranch && options.activeBranch.toLowerCase() !== activeBranch)
	) {
		return;
	}
	const reqForce = Boolean(options.force);
	const queueIds = options.queueIds?.length ? new Set(options.queueIds) : undefined;
	if (pendingSync) {
		const current = pendingSync;
		const queueCovered =
			!current.queueIds ||
			(queueIds ? [...queueIds].every((id) => current.queueIds!.has(id)) : false);
		if (current.branch === activeBranch && (!reqForce || current.force) && queueCovered) {
			return current.promise;
		}
		await current.promise;
		if (getOfflineSessionBranch(readOfflineSessionSnapshot()) !== activeBranch) return;
		return syncPendingTransactions(options);
	}
	const flight = {
		branch: activeBranch,
		force: reqForce,
		queueIds,
		promise: Promise.resolve()
	};
	flight.promise = Promise.resolve()
		.then(() => runPendingTransactionSync(activeBranch, reqForce, queueIds))
		.finally(() => {
			if (pendingSync === flight) pendingSync = null;
		});
	pendingSync = flight;
	return flight.promise;
}

if (typeof window !== 'undefined') {
	// Timer hilang saat tab ditutup, tetapi antrean dan tenggat retry tetap ada di IndexedDB.
	schedulePendingSync(250);
	window.addEventListener('online', () => void syncPendingTransactions());
	window.addEventListener('pending-changed', () => schedulePendingSync(500));
	window.addEventListener('auth-session-refreshed', () => {
		void retryFailedPendingTransactions(['auth']).then(() => syncPendingTransactions());
	});
}
