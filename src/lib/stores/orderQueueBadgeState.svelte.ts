import { browser } from '$app/environment';
import { realtimeManager } from '$lib/realtime/realtimeManager';
import { fetchOrderQueue } from '$lib/services/orderQueueService';
import { getPendingTransactions } from '$lib/utils/offline';
import {
	buildLocalCardFromPending,
	loadQueueSnapshot,
	loadStatusIntents,
	mergeQueueWithLocal,
	type UiOrder
} from '$lib/utils/orderQueueLocal';
import { currentBranch, currentUserId } from '$lib/stores/orderQueueStoreHelpers';

export type CountSource = 'server' | 'cached' | 'unknown';

let pendingCount = $state(0);
let countSource = $state<CountSource>('unknown');
let countFailed = $state(false);
let badgeStarted = false;
let badgeDisposers: Array<() => void> = [];
let badgeRequested = 0;
let badgePromise: Promise<void> | null = null;

function setUnknownCount(): void {
	pendingCount = 0;
	countSource = 'unknown';
	countFailed = true;
}

async function recomputeBadge(): Promise<void> {
	const branch = currentBranch();
	const userId = currentUserId();
	if (!branch || !userId) {
		setUnknownCount();
		return;
	}
	const [snapshot, intents, pendingTransactions] = await Promise.all([
		loadQueueSnapshot(branch, userId),
		loadStatusIntents(branch),
		getPendingTransactions()
	]);
	if (currentBranch() !== branch || currentUserId() !== userId) {
		setUnknownCount();
		void refreshOrderQueueBadge();
		return;
	}
	const pendings = pendingTransactions as Array<Record<string, unknown>>;
	const localCards = pendings
		.map((item) => buildLocalCardFromPending(item, branch))
		.filter((card): card is UiOrder => card !== null);
	const activeIntents = intents.filter((intent) => intent.userId === userId);
	const hasOverlay = localCards.length > 0 || activeIntents.length > 0;
	if (!navigator.onLine) {
		const cachedCards = mergeQueueWithLocal(
			snapshot?.items ?? [],
			pendings,
			activeIntents,
			branch,
			userId
		);
		const hasData =
			snapshot !== null ||
			localCards.length > 0 ||
			activeIntents.some((intent) => intent.card !== undefined);
		if (!hasData) {
			setUnknownCount();
			return;
		}
		pendingCount = cachedCards.filter((card) => card.preparation_state !== 'done').length;
		countSource = 'cached';
		countFailed = false;
		return;
	}
	if (!hasOverlay) {
		const response = await fetchOrderQueue('pending', { limit: 1 });
		if (currentBranch() !== branch || currentUserId() !== userId) {
			setUnknownCount();
			void refreshOrderQueueBadge();
			return;
		}
		pendingCount = response.pending_count;
		countSource = 'server';
		countFailed = false;
		return;
	}
	const cachedCards = mergeQueueWithLocal(
		snapshot?.items ?? [],
		pendings,
		activeIntents,
		branch,
		userId
	);
	const hasData =
		snapshot !== null ||
		localCards.length > 0 ||
		activeIntents.some((intent) => intent.card !== undefined);
	if (!hasData) {
		setUnknownCount();
		return;
	}
	pendingCount = cachedCards.filter((card) => card.preparation_state !== 'done').length;
	countSource = 'cached';
	countFailed = false;
}

function refreshOrderQueueBadge(): Promise<void> {
	if (!browser) return Promise.resolve();
	badgeRequested++;
	if (badgePromise) return badgePromise;
	const refresh = async (): Promise<void> => {
		for (;;) {
			const generation = badgeRequested;
			try {
				await recomputeBadge();
			} catch {
				setUnknownCount();
			}
			await Promise.resolve();
			if (generation === badgeRequested) {
				badgePromise = null;
				return;
			}
		}
	};
	badgePromise = Promise.resolve().then(refresh);
	return badgePromise;
}

function startBadge(): void {
	if (!browser || badgeStarted) return;
	badgeStarted = true;
	const refresh = () => void refreshOrderQueueBadge();
	badgeDisposers.push(
		realtimeManager.subscribe('buku_kas', refresh),
		realtimeManager.subscribe('transaksi_kasir', refresh)
	);
	window.addEventListener('online', refresh);
	window.addEventListener('offline', refresh);
	window.addEventListener('pending-synced', refresh);
	window.addEventListener('antrean-synced', refresh);
	window.addEventListener('antrean-conflict', refresh);
	window.addEventListener('pending-changed', refresh);
	window.addEventListener('auth-session-refreshed', refresh);
	badgeDisposers.push(() => {
		window.removeEventListener('offline', refresh);
		window.removeEventListener('online', refresh);
		window.removeEventListener('pending-synced', refresh);
		window.removeEventListener('antrean-synced', refresh);
		window.removeEventListener('antrean-conflict', refresh);
		window.removeEventListener('auth-session-refreshed', refresh);
		window.removeEventListener('pending-changed', refresh);
	});
	void refreshOrderQueueBadge();
}

export const orderQueueBadge = {
	get count(): number {
		startBadge();
		return pendingCount;
	},
	get countSource(): CountSource {
		return countSource;
	},
	get failed(): boolean {
		return countFailed;
	},
	refresh: refreshOrderQueueBadge,
	dispose(): void {
		for (const dispose of badgeDisposers) dispose();
		badgeDisposers = [];
		badgeStarted = false;
	}
};
