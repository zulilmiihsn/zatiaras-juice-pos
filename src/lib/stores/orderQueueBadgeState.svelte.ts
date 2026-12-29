import { productionEvents, productionOverlay } from '$lib/services/productionClient';
import { getOfflineSessionRevision } from '$lib/auth/offlineSession';
import type { ProductionPage } from '$lib/utils/productionOrders';
import { browser } from '$app/environment';
import { realtimeManager } from '$lib/realtime/realtimeManager';
import { fetchPendingOrderCount } from '$lib/services/orderQueueService';
import { getPendingTransactions } from '$lib/utils/offline';
import {
	buildLocalCardFromPending,
	mergeQueueWithLocal,
	type UiOrder
} from '$lib/utils/orderQueueCards';
import { loadQueueSnapshot } from '$lib/utils/orderQueueSnapshot';
import { loadStatusIntents } from '$lib/utils/orderQueueLocal';
import { currentBranch, currentUserId } from '$lib/stores/orderQueueStoreHelpers';

export type CountSource = 'server' | 'cached' | 'unknown';

let pendingCount = $state(0);
let countSource = $state<CountSource>('unknown');
let countFailed = $state(false);
let badgeStarted = false;
let badgeDisposers: Array<() => void> = [];
let badgeRequested = 0;
let invalidatedThrough = 0;
let badgePromise: Promise<void> | null = null;
let reconnectQueue: (() => void) | undefined;
let productionScope: string | undefined;
let pageTotal: { identity: string; count: number } | undefined;

function scopeKey() {
	return JSON.stringify([currentBranch(), currentUserId(), getOfflineSessionRevision()]);
}

function setUnknownCount(): void {
	pendingCount = 0;
	countSource = 'unknown';
	countFailed = true;
}

function canPublish(generation: number): boolean {
	return generation === badgeRequested && generation > invalidatedThrough;
}

async function recomputeBadge(generation: number): Promise<void> {
	const page = pageTotal;
	pageTotal = undefined;
	const identity = scopeKey();
	if (productionScope !== identity) productionScope = undefined;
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
	const overlay = await productionOverlay({ branch, userId }, intents);
	if (!canPublish(generation)) return;
	if (identity !== scopeKey()) {
		setUnknownCount();
		void refreshOrderQueueBadge();
		return;
	}
	const pendings = pendingTransactions as Array<Record<string, unknown>>;
	const localCards = pendings
		.map((item) => buildLocalCardFromPending(item, branch))
		.filter((card): card is UiOrder => card !== null);
	const activeIntents = overlay.intents.filter((intent) => intent.userId === userId);
	const hasOverlay = overlay.cards.length > 0 || localCards.length > 0 || activeIntents.length > 0;
	if (!navigator.onLine || hasOverlay) {
		const cachedCards = mergeQueueWithLocal(
			snapshot?.items ?? [],
			pendings,
			activeIntents,
			branch,
			userId,
			overlay.cards
		);
		const hasData =
			snapshot !== null ||
			overlay.cards.length > 0 ||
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

	const combined = productionScope === identity;
	const result =
		page?.identity === identity
			? { count: page.count, production: false }
			: await fetchPendingOrderCount(combined ? { branch, userId } : undefined);
	if (!canPublish(generation)) return;
	if (identity !== scopeKey()) {
		setUnknownCount();
		void refreshOrderQueueBadge();
		return;
	}
	if (combined && !result.production) productionScope = undefined;
	pendingCount = result.count;
	countSource = 'server';
	countFailed = false;
	return;
}

function refreshOrderQueueBadge(page?: { identity: string; count: number }): Promise<void> {
	if (!browser) return Promise.resolve();
	pageTotal = page;
	badgeRequested++;
	if (badgePromise) return badgePromise;
	const refresh = async (): Promise<void> => {
		for (;;) {
			const generation = badgeRequested;
			try {
				await recomputeBadge(generation);
			} catch {
				if (canPublish(generation)) setUnknownCount();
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
	// A socket reconnect does not replay missed rows. The mounted queue can refresh
	// both the page and its badge in one request. Else ask for a scoped count only.
	let scheduled: ReturnType<typeof setTimeout> | undefined;
	const catchUp = (branch: unknown) => {
		if (!branch || branch !== currentBranch() || !currentUserId() || !navigator.onLine) return;
		const identity = scopeKey();
		// An older zero must neither hide the badge nor cancel the pending journal read.
		invalidatedThrough = badgeRequested;
		if (scheduled !== undefined) clearTimeout(scheduled);
		scheduled = setTimeout(() => {
			scheduled = undefined;
			if (identity !== scopeKey() || !navigator.onLine) return;
			productionScope = identity;
			if (reconnectQueue) reconnectQueue();
			else refresh();
		}, 50);
	};
	const connected = (event: Event) => {
		const detail = (event as CustomEvent<{ branch: string; reconnect: boolean }>).detail;
		if (detail?.reconnect) catchUp(detail.branch);
	};
	window.addEventListener('realtime-connected', connected);
	badgeDisposers.push(
		realtimeManager.subscribe('buku_kas', refresh),
		realtimeManager.subscribe('transaksi_kasir', refresh),
		realtimeManager.subscribe('kiosk_production', ({ branch_id }) => {
			if (!reconnectQueue) catchUp(branch_id);
		}),
		() => {
			if (scheduled !== undefined) clearTimeout(scheduled);
			window.removeEventListener('realtime-connected', connected);
		}
	);
	for (const event of productionEvents) window.addEventListener(event, refresh);
	window.addEventListener('online', refresh);
	window.addEventListener('offline', refresh);
	window.addEventListener('pending-synced', refresh);
	window.addEventListener('antrean-synced', refresh);
	window.addEventListener('antrean-conflict', refresh);
	window.addEventListener('pending-changed', refresh);
	window.addEventListener('auth-session-refreshed', refresh);
	badgeDisposers.push(() => {
		for (const event of productionEvents) window.removeEventListener(event, refresh);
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
	refresh() {
		startBadge();
		return refreshOrderQueueBadge();
	},
	mountQueue(reload: () => void) {
		reconnectQueue = reload;
		startBadge();
		return () => {
			if (reconnectQueue !== reload) return;
			reconnectQueue = undefined;
			if (productionScope === scopeKey()) void refreshOrderQueueBadge();
		};
	},
	fromPage(count: number, production?: ProductionPage | null) {
		const identity = scopeKey();
		if (production === null || production?.before || production?.orders.length) {
			productionScope = identity;
			return refreshOrderQueueBadge();
		}
		productionScope = undefined;
		return refreshOrderQueueBadge(
			Number.isSafeInteger(count) && count >= 0 ? { identity, count } : undefined
		);
	},
	dispose(): void {
		for (const dispose of badgeDisposers) dispose();
		badgeDisposers = [];
		badgeStarted = false;
		invalidatedThrough = badgeRequested;
		productionScope = undefined;
		reconnectQueue = undefined;
	}
};
