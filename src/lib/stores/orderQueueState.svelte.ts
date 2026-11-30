import { browser } from '$app/environment';
import { realtimeManager } from '$lib/realtime/realtimeManager';
import { fetchOrderQueue } from '$lib/services/orderQueueService';
import { syncOrderStatusIntents } from '$lib/services/orderQueueSync';
import { syncPendingTransactions } from '$lib/services/offlineSync';
import { getPendingTransactions } from '$lib/utils/offline';
import {
	clearOtherQueueSnapshots,
	filterQueueOrders,
	loadQueueSnapshot,
	loadStatusIntents,
	mergeQueueWithLocal,
	saveQueueSnapshot,
	saveStatusIntent,
	STATUS_STORAGE_MESSAGE,
	type StatusIntent,
	type UiOrder
} from '$lib/utils/orderQueueLocal';
import type {
	OrderQueueCounts,
	OrderQueueItem,
	PreparationState
} from '$lib/server/orderQueue/types';
import { orderQueueBadge, type CountSource } from '$lib/stores/orderQueueBadgeState.svelte';
import {
	CONFLICT_STATUS_MESSAGE,
	currentBranch,
	currentUserId,
	FAILED_STATUS_MESSAGE,
	mergePages,
	OFFLINE_STATUS_MESSAGE,
	scopeKey,
	SESSION_STATUS_MESSAGE,
	sortPending
} from '$lib/stores/orderQueueStoreHelpers';

export { orderQueueBadge, type CountSource };

export function createOrderQueueState() {
	let items = $state<UiOrder[]>([]);
	let loading = $state(false);
	let loadError = $state('');
	let isOnlineState = $state(browser ? navigator.onLine : true);
	let statusSyncMessage = $state('');
	let statusSyncing = $state(false);
	let pendingStatusCount = $state(0);
	let activeTab = $state<PreparationState>('pending');
	let tabCounts = $state<OrderQueueCounts | null>(null);
	let tabCountsCached = $state(false);
	let hasMore = $state(false);
	let nextCursor = $state<string | null>(null);
	let syncing = $state<Record<string, boolean>>({});
	let searchKeyword = $state('');
	const filteredItems = $derived(filterQueueOrders(items, searchKeyword));
	let disposers: Array<() => void> = [];
	let started = false;
	let loadGen = 0;
	let loadedScope = '';
	let serverViewReady = false;
	let statusRetryRequested = false;
	let statusRetryInFlight: Promise<void> | null = null;
	const loadedDtos = new Map<PreparationState, OrderQueueItem[]>();

	function viewIsCurrent(
		gen: number,
		tab: PreparationState,
		branch: string,
		userId: string
	): boolean {
		return (
			gen === loadGen &&
			activeTab === tab &&
			currentBranch() === branch &&
			currentUserId() === userId
		);
	}

	function loadedServerItems(): OrderQueueItem[] {
		return loadedDtos.get(activeTab) ?? [];
	}

	async function includeLegacyIntentCards(
		serverItems: OrderQueueItem[],
		intents: StatusIntent[],
		branch: string,
		userId: string
	): Promise<OrderQueueItem[]> {
		const legacyKeys = new Set(
			intents
				.filter((intent) => intent.userId === userId && !intent.card)
				.map((intent) => intent.idempotency_key)
		);
		if (!legacyKeys.size) return serverItems;
		const existingKeys = new Set(serverItems.map((item) => item.idempotency_key));
		const snapshot = await loadQueueSnapshot(branch, userId);
		const fallbackItems = (snapshot?.items ?? []).filter(
			(item) => legacyKeys.has(item.idempotency_key) && !existingKeys.has(item.idempotency_key)
		);
		return [...serverItems, ...fallbackItems];
	}

	async function rebuildVisible(): Promise<void> {
		const branch = currentBranch();
		const userId = currentUserId();
		if (!branch || !userId) {
			items = [];
			return;
		}
		if (browser && !navigator.onLine) {
			await loadFromLocal(activeTab, loadGen, branch, userId);
			return;
		}
		const [intents, pendingTransactions] = await Promise.all([
			loadStatusIntents(branch),
			getPendingTransactions()
		]);
		const projection = await includeLegacyIntentCards(loadedServerItems(), intents, branch, userId);
		const merged = mergeQueueWithLocal(
			projection,
			pendingTransactions as Array<Record<string, unknown>>,
			intents,
			branch,
			userId
		);
		if (currentBranch() === branch && currentUserId() === userId) {
			items = merged.filter((card) => card.preparation_state === activeTab);
			pendingStatusCount = intents.length;
		}
	}

	async function loadFromServer(
		tab: PreparationState,
		cursor: string | null,
		append: boolean,
		gen: number,
		branch: string,
		userId: string
	): Promise<void> {
		const page = await fetchOrderQueue(tab, { cursor, limit: 50 });
		if (!viewIsCurrent(gen, tab, branch, userId)) return;
		const previous = append ? (loadedDtos.get(tab) ?? []) : [];
		const loaded = append ? mergePages(previous, page.items) : page.items;
		const pendings = (await getPendingTransactions()) as Array<Record<string, unknown>>;
		const intents = await loadStatusIntents(branch);
		if (!viewIsCurrent(gen, tab, branch, userId)) return;
		if (tab !== 'done') {
			const otherTab = tab === 'pending' ? 'processing' : 'pending';
			const otherItems = (loadedDtos.get(otherTab) ?? []).filter(
				(item) => item.preparation_state === otherTab
			);
			const snapshotItems = sortPending(
				mergePages(
					otherItems,
					loaded.filter((item) => item.preparation_state === tab)
				)
			);
			// Keep the authoritative online response visible if this offline-only cache write fails.
			await saveQueueSnapshot(branch, userId, snapshotItems, page.pending_count, {
				isCurrent: () => viewIsCurrent(gen, tab, branch, userId)
			}).catch(() => {});
			if (!viewIsCurrent(gen, tab, branch, userId)) return;
		}
		const projection = await includeLegacyIntentCards(loaded, intents, branch, userId);
		if (!viewIsCurrent(gen, tab, branch, userId)) return;
		const merged = mergeQueueWithLocal(projection, pendings, intents, branch, userId).filter(
			(card) => card.preparation_state === tab
		);
		if (!viewIsCurrent(gen, tab, branch, userId)) return;
		loadedDtos.set(tab, loaded);
		tabCounts = page.counts ?? null;
		tabCountsCached = false;
		serverViewReady = true;
		items = merged;
		pendingStatusCount = intents.length;
		hasMore = page.hasMore;
		nextCursor = page.nextCursor;
		void orderQueueBadge.refresh();
	}

	async function loadFromLocal(
		tab: PreparationState,
		gen: number,
		branch: string,
		userId: string
	): Promise<void> {
		const snapshot = await loadQueueSnapshot(branch, userId);
		const pendingTransactions = await getPendingTransactions();
		const intents = await loadStatusIntents(branch);
		if (!viewIsCurrent(gen, tab, branch, userId)) return;
		const merged = mergeQueueWithLocal(
			snapshot?.items ?? [],
			pendingTransactions as Array<Record<string, unknown>>,
			intents,
			branch,
			userId
		);
		tabCounts = null;
		tabCountsCached = true;
		if (snapshot || merged.length > 0) {
			tabCounts = { pending: 0, processing: 0, done: 0 };
			for (const card of merged) tabCounts[card.preparation_state]++;
		}
		items = merged.filter((card) => card.preparation_state === tab);
		serverViewReady = false;
		pendingStatusCount = intents.length;
		hasMore = false;
		nextCursor = null;
		void orderQueueBadge.refresh();
	}

	async function load(tab: PreparationState = activeTab, append = false): Promise<void> {
		const gen = ++loadGen;
		loading = true;
		loadError = '';
		const branch = currentBranch();
		const userId = currentUserId();
		if (!branch || !userId) {
			items = [];
			serverViewReady = false;
			tabCounts = null;
			loadError = SESSION_STATUS_MESSAGE;
			loading = false;
			return;
		}
		const key = scopeKey(branch, userId);
		if (loadedScope && loadedScope !== key) {
			tabCounts = null;
			loadedDtos.clear();
			serverViewReady = false;
			items = [];
			nextCursor = null;
			hasMore = false;
		}
		loadedScope = key;
		const previousPagination = { hasMore, nextCursor };
		try {
			if (!browser || navigator.onLine) {
				await loadFromServer(tab, append ? nextCursor : null, append, gen, branch, userId);
			} else {
				await loadFromLocal(tab, gen, branch, userId);
			}
		} catch (err) {
			if (gen !== loadGen) return;
			loadError = err instanceof Error ? err.message : 'Gagal memuat Antrean';
			if (browser) {
				try {
					await loadFromLocal(tab, gen, branch, userId);
					if (viewIsCurrent(gen, tab, branch, userId)) {
						hasMore = previousPagination.hasMore;
						nextCursor = previousPagination.nextCursor;
					}
				} catch (localError) {
					loadError = localError instanceof Error ? localError.message : STATUS_STORAGE_MESSAGE;
					statusSyncMessage = STATUS_STORAGE_MESSAGE;
					pendingStatusCount = -1;
				}
			}
		} finally {
			if (gen === loadGen) loading = false;
		}
	}

	async function setTab(tab: PreparationState): Promise<void> {
		if (activeTab === tab) {
			await load(tab);
			return;
		}
		activeTab = tab;
		serverViewReady = false;
		items = [];
		nextCursor = null;
		hasMore = false;
		await load(tab);
	}

	async function runStatusRetry(): Promise<void> {
		statusSyncing = true;
		statusSyncMessage = '';
		try {
			const branch = currentBranch();
			if (!branch || !navigator.onLine) {
				statusSyncMessage = branch ? OFFLINE_STATUS_MESSAGE : SESSION_STATUS_MESSAGE;
				return;
			}
			await syncPendingTransactions({ activeBranch: branch });
			if (currentBranch() !== branch) {
				statusSyncMessage = SESSION_STATUS_MESSAGE;
				return;
			}
			const result = await syncOrderStatusIntents(branch);
			const intents = await loadStatusIntents(branch);
			pendingStatusCount = intents.length;
			if (!statusSyncMessage) {
				if (result.conflicts > 0) statusSyncMessage = CONFLICT_STATUS_MESSAGE;
				else if (result.failed > 0 || intents.length > 0) statusSyncMessage = FAILED_STATUS_MESSAGE;
			}
			// Skip empty recovery only after this scope has a server view; cold/cache recovery still loads.
			if (
				!serverViewReady ||
				loadedScope !== scopeKey(branch, currentUserId() ?? '') ||
				loadError !== '' ||
				result.synced > 0 ||
				result.conflicts > 0 ||
				result.failed > 0 ||
				intents.length > 0
			) {
				await load(activeTab);
			}
			await orderQueueBadge.refresh();
		} catch (error) {
			statusSyncMessage =
				error instanceof Error && error.message === SESSION_STATUS_MESSAGE
					? SESSION_STATUS_MESSAGE
					: STATUS_STORAGE_MESSAGE;
			pendingStatusCount = -1;
			await orderQueueBadge.refresh();
		} finally {
			statusSyncing = false;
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
		if (syncing[card.idempotency_key]) return;
		const branch = currentBranch();
		const userId = currentUserId();
		if (!branch || !userId) {
			statusSyncMessage = SESSION_STATUS_MESSAGE;
			return;
		}
		syncing = { ...syncing, [card.idempotency_key]: true };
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
			await rebuildVisible();
			await orderQueueBadge.refresh();
			if (!navigator.onLine) {
				statusSyncMessage = OFFLINE_STATUS_MESSAGE;
				return;
			}
			await retryStatusSync();
		} catch (error) {
			statusSyncMessage = error instanceof Error ? error.message : STATUS_STORAGE_MESSAGE;
			if (
				statusSyncMessage !==
				'Terlalu banyak perubahan status belum tersinkron. Sinkronkan dulu lalu coba lagi.'
			) {
				statusSyncMessage = STATUS_STORAGE_MESSAGE;
			}
		} finally {
			const next = { ...syncing };
			delete next[card.idempotency_key];
			syncing = next;
		}
	}

	function handleRecovery(): void {
		void retryStatusSync();
	}

	function handleReload(): void {
		void load(activeTab);
		void orderQueueBadge.refresh();
	}

	function start(): void {
		if (!browser || started) return;
		started = true;
		const branch = currentBranch();
		const userId = currentUserId();
		if (branch && userId) void clearOtherQueueSnapshots(branch, userId);
		const reload = () => handleReload();
		const recover = () => handleRecovery();
		const checkoutRecovered = () => {
			reload();
			recover();
		};
		const onSyncMessage = (event: Event) => {
			const kind = (event as CustomEvent<{ kind?: string }>).detail?.kind;
			if (kind === 'session') statusSyncMessage = SESSION_STATUS_MESSAGE;
			else if (kind === 'storage') statusSyncMessage = STATUS_STORAGE_MESSAGE;
			else if (kind === 'conflict') statusSyncMessage = CONFLICT_STATUS_MESSAGE;
			else if (kind === 'failed') statusSyncMessage = FAILED_STATUS_MESSAGE;
		};
		disposers.push(
			realtimeManager.subscribe('buku_kas', reload),
			realtimeManager.subscribe('transaksi_kasir', reload)
		);
		const onOnline = () => {
			isOnlineState = true;
			recover();
		};
		const onOffline = () => {
			isOnlineState = false;
		};
		isOnlineState = navigator.onLine;
		window.addEventListener('online', onOnline);
		window.addEventListener('offline', onOffline);
		window.addEventListener('pending-synced', checkoutRecovered);
		window.addEventListener('auth-session-refreshed', recover);
		window.addEventListener('antrean-synced', reload);
		window.addEventListener('antrean-conflict', reload);
		window.addEventListener('antrean-sync-message', onSyncMessage);
		disposers.push(() => {
			window.removeEventListener('online', onOnline);
			window.removeEventListener('offline', onOffline);
			window.removeEventListener('pending-synced', checkoutRecovered);
			window.removeEventListener('auth-session-refreshed', recover);
			window.removeEventListener('antrean-synced', reload);
			window.removeEventListener('antrean-conflict', reload);
			window.removeEventListener('antrean-sync-message', onSyncMessage);
		});
		const onFocus = () => {
			if (navigator.onLine) recover();
		};
		window.addEventListener('focus', onFocus);
		disposers.push(() => window.removeEventListener('focus', onFocus));
		if (navigator.onLine) void retryStatusSync();
		else void load(activeTab);
		void orderQueueBadge.refresh();
	}

	function dispose(): void {
		loadGen++;
		serverViewReady = false;
		for (const dispose of disposers) dispose();
		disposers = [];
		started = false;
	}

	return {
		get tabCounts() {
			return tabCounts;
		},
		get tabCountsCached() {
			return tabCountsCached;
		},
		get items() {
			return items;
		},
		get filteredItems() {
			return filteredItems;
		},
		get searchKeyword() {
			return searchKeyword;
		},
		set searchKeyword(value: string) {
			searchKeyword = value;
		},
		get loading() {
			return loading;
		},
		get error() {
			return loadError;
		},
		get statusSyncMessage() {
			return statusSyncMessage;
		},
		get statusSyncing() {
			return statusSyncing;
		},
		get pendingStatusCount() {
			return pendingStatusCount;
		},
		get countSource() {
			return orderQueueBadge.countSource;
		},
		get countFailed() {
			return orderQueueBadge.failed;
		},
		get activeTab() {
			return activeTab;
		},
		get hasMore() {
			return hasMore;
		},
		get syncing() {
			return syncing;
		},
		get pendingCount() {
			return orderQueueBadge.count;
		},
		get isOnline() {
			return isOnlineState;
		},
		load,
		loadMore(): Promise<void> {
			if (!hasMore || loading) return Promise.resolve();
			return load(activeTab, true);
		},
		setTab,
		setStatus,
		retryStatusSync,
		start,
		dispose
	};
}
