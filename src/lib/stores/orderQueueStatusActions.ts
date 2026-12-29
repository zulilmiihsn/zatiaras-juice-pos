import { browser } from '$app/environment';
import { syncOrderStatusIntents, syncProductionIntents } from '$lib/services/orderQueueSync';
import { syncPendingTransactions } from '$lib/services/offlineSync';
import {
	loadStatusIntents,
	saveStatusIntent,
	STATUS_STORAGE_MESSAGE
} from '$lib/utils/orderQueueLocal';
import { type UiOrder } from '$lib/utils/orderQueueCards';
import type { PreparationState } from '$lib/server/orderQueue/types';
import { orderQueueBadge } from '$lib/stores/orderQueueBadgeState.svelte';
import {
	CONFLICT_STATUS_MESSAGE,
	FAILED_STATUS_MESSAGE,
	OFFLINE_STATUS_MESSAGE,
	scopeKey,
	SESSION_STATUS_MESSAGE
} from './orderQueueStoreHelpers';
import type { OrderQueueStateContext } from './orderQueueView';

export function createOrderQueueStatusActions(
	s: OrderQueueStateContext,
	view: {
		load(tab: PreparationState): Promise<void>;
		rebuildVisible(): Promise<void>;
	}
) {
	let statusRetryRequested = false;
	let statusRetryInFlight: Promise<void> | null = null;

	async function runStatusRetry(): Promise<void> {
		s.statusSyncing = true;
		s.statusSyncMessage = '';
		try {
			const branch = s.currentBranch();
			const userId = s.currentUserId();
			if (!branch || !navigator.onLine) {
				s.statusSyncMessage = branch ? OFFLINE_STATUS_MESSAGE : SESSION_STATUS_MESSAGE;
				return;
			}
			if (!s.kioskOnly) await syncPendingTransactions({ activeBranch: branch });
			if (s.currentBranch() !== branch || s.currentUserId() !== userId) {
				s.statusSyncMessage = SESSION_STATUS_MESSAGE;
				return;
			}
			if (userId)
				await syncProductionIntents(
					{ branch, userId },
					() => s.currentBranch() === branch && s.currentUserId() === userId
				);
			if (s.currentBranch() !== branch || s.currentUserId() !== userId) return;
			const result = s.kioskOnly ? null : await syncOrderStatusIntents(branch);
			const intents = (await loadStatusIntents(branch)).filter(
				(i) => i.userId === userId && (!s.kioskOnly || i.card?.production)
			);
			if (s.currentBranch() !== branch || s.currentUserId() !== userId) return;
			s.pendingStatusCount = intents.length;
			if (!s.statusSyncMessage) {
				if (result?.conflicts) s.statusSyncMessage = CONFLICT_STATUS_MESSAGE;
				else if (result?.failed || intents.length > 0) s.statusSyncMessage = FAILED_STATUS_MESSAGE;
			}
			// Skip empty recovery only after this scope has a server view; cold/cache recovery still loads.
			if (
				!s.serverViewReady ||
				s.loadedScope !== scopeKey(branch, s.currentUserId() ?? '') ||
				s.loadError !== '' ||
				result?.synced ||
				result?.conflicts ||
				result?.failed ||
				intents.length > 0
			) {
				await view.load(s.activeTab);
			}
			if (!s.kioskOnly) await orderQueueBadge.refresh();
		} catch (error) {
			s.statusSyncMessage =
				error instanceof Error && error.message === SESSION_STATUS_MESSAGE
					? SESSION_STATUS_MESSAGE
					: STATUS_STORAGE_MESSAGE;
			s.pendingStatusCount = -1;
			if (!s.kioskOnly) await orderQueueBadge.refresh();
		} finally {
			s.statusSyncing = false;
		}
	}

	function retryStatusSync(): Promise<void> {
		if (!browser) return Promise.resolve();
		statusRetryRequested = true;
		if (statusRetryInFlight) return statusRetryInFlight;
		statusRetryInFlight = Promise.resolve()
			.then(async () => {
				while (statusRetryRequested) {
					statusRetryRequested = false;
					await runStatusRetry();
				}
			})
			.finally(() => {
				statusRetryInFlight = null;
			});
		return statusRetryInFlight;
	}

	async function setStatus(card: UiOrder, target: PreparationState): Promise<void> {
		if (s.syncing[card.idempotency_key]) return;
		const branch = s.currentBranch();
		const userId = s.currentUserId();
		if (!branch || !userId) {
			s.statusSyncMessage = SESSION_STATUS_MESSAGE;
			return;
		}
		if (s.kioskOnly && (!card.production || target !== 'done')) return;
		s.syncing = { ...s.syncing, [card.idempotency_key]: true };
		try {
			await saveStatusIntent({
				branch,
				idempotency_key: card.idempotency_key,
				target,
				expected_revision: card.preparation_revision,
				userId,
				card: {
					...card,
					items: card.items.map((item) => ({
						...item,
						tambahan: item.tambahan.map((extra) => ({ ...extra }))
					}))
				}
			});
			await view.rebuildVisible();
			if (!s.kioskOnly) await orderQueueBadge.refresh();
			if (!navigator.onLine) {
				s.statusSyncMessage = OFFLINE_STATUS_MESSAGE;
				return;
			}
			await retryStatusSync();
		} catch (error) {
			s.statusSyncMessage = error instanceof Error ? error.message : STATUS_STORAGE_MESSAGE;
			if (
				s.statusSyncMessage !==
				'Terlalu banyak perubahan status belum tersinkron. Sinkronkan dulu lalu coba lagi.'
			) {
				s.statusSyncMessage = STATUS_STORAGE_MESSAGE;
			}
		} finally {
			const next = { ...s.syncing };
			delete next[card.idempotency_key];
			s.syncing = next;
		}
	}

	return { retryStatusSync, setStatus };
}
