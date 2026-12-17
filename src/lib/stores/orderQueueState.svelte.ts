import { browser } from '$app/environment';
import { realtimeManager } from '$lib/realtime/realtimeManager';
import { fetchOrderQueue } from '$lib/services/orderQueueService';
import {
	productionOverlay,
	productionEvents,
	rememberProduction,
	deviceProductionPage,
	webProductionPage,
	forgetProduction
} from '$lib/services/productionClient';
import { getOfflineSessionRevision, hasManagedCashierSession } from '$lib/auth/offlineSession';
import {
	KIOSK_SNAPSHOT_UPDATE,
	type KioskSnapshotUpdate
} from '$lib/services/kioskOfflineReadiness';
import { KioskSessionExpired, type KioskPosSession } from '$lib/services/kioskPosSession';
import { syncOrderStatusIntents, syncProductionIntents } from '$lib/services/orderQueueSync';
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
	currentBranch as currentWebBranch,
	currentUserId as currentWebUserId,
	FAILED_STATUS_MESSAGE,
	mergePages,
	OFFLINE_STATUS_MESSAGE,
	scopeKey,
	SESSION_STATUS_MESSAGE,
	sortPending
} from '$lib/stores/orderQueueStoreHelpers';

export { orderQueueBadge, type CountSource };

export function createOrderQueueState(initialTab: PreparationState = 'pending') {
	let items = $state<UiOrder[]>([]);
	let loading = $state(false);
	let loadError = $state('');
	let isOnlineState = $state(browser ? navigator.onLine : true);
	let statusSyncMessage = $state('');
	let productionBefore = $state<number | null>(null);
	let productionWarning = $state('');
	let statusSyncing = $state(false);
	let pendingStatusCount = $state(0);
	let activeTab = $state<PreparationState>(initialTab);
	let kioskOnly = $state(false);
	let kioskSession: KioskPosSession | null = null;
	let kioskRevision: string | null = null;
	let kioskExpiryTimer: number | undefined;
	let serverCounts: OrderQueueCounts | null = null;
	let productionGen = 0;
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

	function currentKioskSession() {
		return started &&
			kioskSession &&
			kioskRevision &&
			kioskRevision === getOfflineSessionRevision() &&
			kioskSession.branch === localStorage.getItem('selectedBranch') &&
			kioskSession.expiresAt > Date.now()
			? kioskSession
			: null;
	}

	const currentBranch = () =>
		kioskOnly ? (currentKioskSession()?.branch ?? null) : currentWebBranch();
	const currentUserId = () =>
		kioskOnly ? (currentKioskSession()?.userId ?? null) : currentWebUserId();

	function retainKioskSession(session: KioskPosSession | null) {
		kioskSession = session;
		window.clearTimeout(kioskExpiryTimer);
		if (session) {
			kioskExpiryTimer = window.setTimeout(
				() => retainKioskSession(null),
				Math.max(0, session.expiresAt - Date.now())
			);
			return;
		}
		forgetProduction();
		productionBefore = null;
		productionWarning = '';
		statusSyncMessage = '';
		void load(activeTab);
	}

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
		if (kioskOnly || (browser && !navigator.onLine)) {
			await loadFromLocal(activeTab, loadGen, branch, userId);
			return;
		}
		const [intents, pendingTransactions] = await Promise.all([
			loadStatusIntents(branch),
			getPendingTransactions()
		]);
		const overlay = await productionOverlay({ branch, userId }, intents);
		const projection = await includeLegacyIntentCards(
			loadedServerItems(),
			overlay.intents,
			branch,
			userId
		);
		const merged = mergeQueueWithLocal(
			projection,
			pendingTransactions as Array<Record<string, unknown>>,
			overlay.intents,
			branch,
			userId,
			overlay.cards
		);
		if (currentBranch() === branch && currentUserId() === userId) {
			items = merged.filter((card) => card.preparation_state === activeTab);
			updateCounts(overlay, userId);
			pendingStatusCount = overlay.intents.filter((i) => i.userId === userId).length;
		}
	}

	function updateCounts(overlay: Awaited<ReturnType<typeof productionOverlay>>, userId: string) {
		tabCounts = serverCounts ? { ...serverCounts } : null;
		tabCountsCached = overlay.cards.length > 0 || productionBefore !== null;
		if (!tabCounts) return;
		const seen = new Map([...loadedDtos.values()].flat().map((row) => [row.idempotency_key, row]));
		const desired = new Map(
			overlay.intents.filter((i) => i.userId === userId).map((i) => [i.idempotency_key, i.target])
		);
		for (const card of overlay.cards) {
			const official = seen.get(card.idempotency_key);
			const state = desired.get(card.idempotency_key) ?? card.preparation_state;
			if (!official) tabCounts[state]++;
			else if (
				official.preparation_revision === 0 &&
				official.preparation_state === 'processing' &&
				state === 'done' &&
				tabCounts.processing > 0
			) {
				tabCounts.processing--;
				tabCounts.done++;
			}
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
		if (page.production) {
			rememberProduction({ branch, userId }, page.production);
			productionBefore = page.production.before;
			productionWarning = '';
		} else if (page.production === null)
			productionWarning = 'Pesanan koordinator belum dapat diperiksa.';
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
		const overlay = await productionOverlay({ branch, userId }, intents);
		const projection = await includeLegacyIntentCards(loaded, overlay.intents, branch, userId);
		if (!viewIsCurrent(gen, tab, branch, userId)) return;
		const merged = mergeQueueWithLocal(
			projection,
			pendings,
			overlay.intents,
			branch,
			userId,
			overlay.cards
		).filter((card) => card.preparation_state === tab);
		if (!viewIsCurrent(gen, tab, branch, userId)) return;
		loadedDtos.set(tab, loaded);
		serverCounts = page.counts ?? null;
		updateCounts(overlay, userId);
		serverViewReady = true;
		items = merged;
		pendingStatusCount = overlay.intents.filter((i) => i.userId === userId).length;
		hasMore = page.hasMore;
		nextCursor = page.nextCursor;
		void orderQueueBadge.fromPage(page.pending_count, page.production);
	}

	async function loadFromLocal(
		tab: PreparationState,
		gen: number,
		branch: string,
		userId: string
	): Promise<void> {
		const snapshot = kioskOnly ? null : await loadQueueSnapshot(branch, userId);
		const pendingTransactions = kioskOnly ? [] : await getPendingTransactions();
		const intents = await loadStatusIntents(branch);
		const overlay = await productionOverlay(
			{ branch, userId },
			kioskOnly ? intents.filter((intent) => intent.card?.production) : intents
		);
		if (!viewIsCurrent(gen, tab, branch, userId)) return;
		const merged = mergeQueueWithLocal(
			snapshot?.items ?? [],
			pendingTransactions as Array<Record<string, unknown>>,
			overlay.intents,
			branch,
			userId,
			overlay.cards
		);
		tabCounts = null;
		tabCountsCached = true;
		if (snapshot || merged.length > 0) {
			tabCounts = { pending: 0, processing: 0, done: 0 };
			for (const card of merged) tabCounts[card.preparation_state]++;
		}
		items = merged.filter((card) => card.preparation_state === tab);
		serverViewReady = false;
		pendingStatusCount = overlay.intents.filter((i) => i.userId === userId).length;
		hasMore = false;
		nextCursor = null;
		if (!kioskOnly) void orderQueueBadge.refresh();
	}

	async function load(tab: PreparationState = activeTab, append = false): Promise<void> {
		if (!started) return;
		const gen = ++loadGen;
		loading = true;
		loadError = '';
		const branch = currentBranch();
		const userId = currentUserId();
		if (!branch || !userId) {
			items = [];
			serverViewReady = false;
			tabCounts = null;
			pendingStatusCount = 0;
			loadError = SESSION_STATUS_MESSAGE;
			loading = false;
			return;
		}
		const key = scopeKey(branch, userId);
		if (loadedScope && loadedScope !== key) {
			productionBefore = null;
			productionWarning = '';
			serverCounts = null;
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
			if (kioskOnly) {
				if (navigator.onLine) {
					const page = await deviceProductionPage({ branch, userId }).catch((error: unknown) => {
						if (error instanceof KioskSessionExpired) throw error;
						return null;
					});
					if (!viewIsCurrent(gen, tab, branch, userId)) return;
					if (page) {
						rememberProduction({ branch, userId }, page);
						productionBefore = page.before;
						productionWarning = '';
					} else productionWarning = 'Pesanan koordinator belum dapat diperiksa.';
				}
				await loadFromLocal(tab, gen, branch, userId);
			} else if (!browser || navigator.onLine) {
				await loadFromServer(tab, append ? nextCursor : null, append, gen, branch, userId);
			} else {
				await loadFromLocal(tab, gen, branch, userId);
			}
		} catch (err) {
			if (gen !== loadGen) return;
			if (kioskOnly && err instanceof KioskSessionExpired) {
				retainKioskSession(null);
				return;
			}
			loadError = err instanceof Error ? err.message : 'Gagal memuat Antrean';
			if (kioskOnly) {
				statusSyncMessage = STATUS_STORAGE_MESSAGE;
				pendingStatusCount = -1;
			} else if (browser) {
				if (navigator.onLine && (hasManagedCashierSession() || productionBefore !== null)) {
					const pending = await productionPage(branch, userId).catch(() => null);
					if (!viewIsCurrent(gen, tab, branch, userId)) return;
					if (pending) {
						rememberProduction({ branch, userId }, pending);
						productionBefore = pending.before;
						productionWarning = 'Daftar pusat belum tersedia. Periksa status sinkronisasi.';
					}
				}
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
			const userId = currentUserId();
			if (!branch || !navigator.onLine) {
				statusSyncMessage = branch ? OFFLINE_STATUS_MESSAGE : SESSION_STATUS_MESSAGE;
				return;
			}
			if (!kioskOnly) await syncPendingTransactions({ activeBranch: branch });
			if (currentBranch() !== branch || currentUserId() !== userId) {
				statusSyncMessage = SESSION_STATUS_MESSAGE;
				return;
			}
			if (userId)
				await syncProductionIntents(
					{ branch, userId },
					() => currentBranch() === branch && currentUserId() === userId
				);
			if (currentBranch() !== branch || currentUserId() !== userId) return;
			const result = kioskOnly ? null : await syncOrderStatusIntents(branch);
			const intents = (await loadStatusIntents(branch)).filter(
				(i) => i.userId === userId && (!kioskOnly || i.card?.production)
			);
			if (currentBranch() !== branch || currentUserId() !== userId) return;
			pendingStatusCount = intents.length;
			if (!statusSyncMessage) {
				if (result?.conflicts) statusSyncMessage = CONFLICT_STATUS_MESSAGE;
				else if (result?.failed || intents.length > 0) statusSyncMessage = FAILED_STATUS_MESSAGE;
			}
			// Skip empty recovery only after this scope has a server view; cold/cache recovery still loads.
			if (
				!serverViewReady ||
				loadedScope !== scopeKey(branch, currentUserId() ?? '') ||
				loadError !== '' ||
				result?.synced ||
				result?.conflicts ||
				result?.failed ||
				intents.length > 0
			) {
				await load(activeTab);
			}
			if (!kioskOnly) await orderQueueBadge.refresh();
		} catch (error) {
			statusSyncMessage =
				error instanceof Error && error.message === SESSION_STATUS_MESSAGE
					? SESSION_STATUS_MESSAGE
					: STATUS_STORAGE_MESSAGE;
			pendingStatusCount = -1;
			if (!kioskOnly) await orderQueueBadge.refresh();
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
		if (kioskOnly && (!card.production || target !== 'done')) return;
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
			if (!kioskOnly) await orderQueueBadge.refresh();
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

	function productionPage(branch: string, userId: string, before?: number | null) {
		return hasManagedCashierSession()
			? deviceProductionPage({ branch, userId }, before)
			: webProductionPage(branch, before);
	}

	// A coordinator signal changes the pending journal only. Avoid rereading D1 on each signal.
	async function refreshProduction() {
		const branch = currentBranch(),
			userId = currentUserId(),
			tab = activeTab,
			gen = loadGen;
		if (!branch || !userId || !navigator.onLine || !started) return;
		if (loading || !serverViewReady) return handleReload();
		const mine = ++productionGen;
		try {
			const page = await productionPage(branch, userId);
			if (mine !== productionGen || !viewIsCurrent(gen, tab, branch, userId)) return;
			rememberProduction({ branch, userId }, page);
			productionBefore = page.before;
			productionWarning = '';
			await rebuildVisible();
			void orderQueueBadge.refresh();
		} catch {
			if (mine === productionGen && viewIsCurrent(gen, tab, branch, userId))
				productionWarning = 'Pesanan koordinator belum dapat diperiksa.';
		}
	}

	function handleRecovery(): void {
		void retryStatusSync();
	}

	function handleReload(): void {
		void load(activeTab);
		if (!kioskOnly) void orderQueueBadge.refresh();
	}

	function start(session?: KioskPosSession): void {
		if (!browser || started) return;
		started = true;
		kioskOnly = Boolean(session);
		if (session) {
			kioskRevision = getOfflineSessionRevision();
			retainKioskSession(session);
		}
		const branch = currentBranch();
		const userId = currentUserId();
		if (!kioskOnly && branch && userId) void clearOtherQueueSnapshots(branch, userId);
		const reload = () => handleReload();
		const recover = () => {
			if (kioskOnly && !currentKioskSession()) retainKioskSession(null);
			else handleRecovery();
		};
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
		if (!kioskOnly)
			disposers.push(
				orderQueueBadge.mountQueue(() => void load(activeTab)),
				realtimeManager.subscribe('kiosk_production', refreshProduction),
				realtimeManager.subscribe('buku_kas', reload),
				realtimeManager.subscribe('transaksi_kasir', reload)
			);
		const onOnline = () => {
			isOnlineState = true;
			recover();
		};
		const onOffline = () => {
			isOnlineState = false;
			if (kioskOnly) reload();
		};
		isOnlineState = navigator.onLine;
		window.addEventListener('online', onOnline);
		window.addEventListener('offline', onOffline);
		for (const event of productionEvents) window.addEventListener(event, reload);
		window.addEventListener('pending-synced', checkoutRecovered);
		window.addEventListener('auth-session-refreshed', recover);
		window.addEventListener('antrean-synced', reload);
		window.addEventListener('antrean-conflict', reload);
		window.addEventListener('antrean-sync-message', onSyncMessage);
		disposers.push(() => {
			window.removeEventListener('online', onOnline);
			window.removeEventListener('offline', onOffline);
			for (const event of productionEvents) window.removeEventListener(event, reload);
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
		if (kioskOnly) {
			const snapshotUpdated = (event: Event) => {
				const update = (event as CustomEvent<KioskSnapshotUpdate>).detail;
				if (update.state === 'unavailable') return;
				if (
					update.state === 'live' &&
					kioskSession &&
					update.session.branch === kioskSession.branch &&
					update.session.userId === kioskSession.userId &&
					kioskRevision === getOfflineSessionRevision()
				)
					retainKioskSession(update.session);
				else retainKioskSession(null);
			};
			const onStorage = () => {
				if (!currentKioskSession()) retainKioskSession(null);
			};
			// Kiosk-only sessions do not have a web socket. Recheck on return without polling.
			const onVisible = () => {
				if (document.visibilityState === 'visible') onFocus();
			};
			window.addEventListener(KIOSK_SNAPSHOT_UPDATE, snapshotUpdated);
			window.addEventListener('storage', onStorage);
			document.addEventListener('visibilitychange', onVisible);
			disposers.push(() => {
				window.removeEventListener(KIOSK_SNAPSHOT_UPDATE, snapshotUpdated);
				window.removeEventListener('storage', onStorage);
				document.removeEventListener('visibilitychange', onVisible);
			});
		}
		if (navigator.onLine) void retryStatusSync();
		else void load(activeTab);
		if (!kioskOnly) void orderQueueBadge.refresh();
	}

	function dispose(): void {
		loadGen++;
		if (browser) window.clearTimeout(kioskExpiryTimer);
		forgetProduction();
		productionBefore = null;
		productionWarning = '';
		serverViewReady = false;
		for (const dispose of disposers) dispose();
		disposers = [];
		started = false;
	}

	return {
		get kioskOnly() {
			return kioskOnly;
		},
		get productionWarning() {
			return productionWarning;
		},
		get productionBefore() {
			return productionBefore;
		},
		async loadEarlierProduction() {
			const branch = currentBranch(),
				userId = currentUserId(),
				tab = activeTab,
				gen = loadGen;
			if (!branch || !userId || !productionBefore || !navigator.onLine || loading) return;
			loading = true;
			try {
				const page = await productionPage(branch, userId, productionBefore);
				if (!viewIsCurrent(gen, tab, branch, userId)) return;
				if (!page) throw new Error('Antrean koordinator belum tersedia.');
				rememberProduction({ branch, userId }, page, true);
				productionBefore = page.before;
				await rebuildVisible();
				void orderQueueBadge.refresh();
			} catch (error) {
				if (
					kioskOnly &&
					error instanceof KioskSessionExpired &&
					viewIsCurrent(gen, tab, branch, userId)
				) {
					retainKioskSession(null);
					return;
				}
				if (viewIsCurrent(gen, tab, branch, userId))
					productionWarning = 'Gagal memuat pesanan koordinator. Coba lagi.';
			} finally {
				if (gen === loadGen) loading = false;
			}
		},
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
			return kioskOnly ? (tabCounts ? 'cached' : 'unknown') : orderQueueBadge.countSource;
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
			return kioskOnly
				? (tabCounts?.pending ?? 0) + (tabCounts?.processing ?? 0)
				: orderQueueBadge.count;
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
