import { browser } from '$app/environment';
import { fetchOrderQueue } from '$lib/services/orderQueueService';
import {
	productionOverlay,
	rememberProduction,
	deviceProductionPage,
	webProductionPage
} from '$lib/services/productionClient';
import { hasManagedCashierSession } from '$lib/auth/offlineSession';
import { KioskSessionExpired } from '$lib/services/kioskPosSession';
import { getPendingTransactions } from '$lib/utils/offline';
import { loadQueueSnapshot, saveQueueSnapshot } from '$lib/utils/orderQueueSnapshot';
import { loadStatusIntents, STATUS_STORAGE_MESSAGE } from '$lib/utils/orderQueueLocal';
import { mergeQueueWithLocal, type UiOrder } from '$lib/utils/orderQueueCards';
import type {
	OrderQueueCounts,
	OrderQueueItem,
	PreparationState
} from '$lib/server/orderQueue/types';
import { orderQueueBadge } from '$lib/stores/orderQueueBadgeState.svelte';
import type { watchKioskQueueSession } from './orderQueueLifecycle';
import {
	includeLegacyIntentCards,
	mergePages,
	scopeKey,
	SESSION_STATUS_MESSAGE,
	sortPending
} from './orderQueueStoreHelpers';

/** Accessors over the queue store's state; the store stays the only owner. */
export interface OrderQueueStateContext {
	items: UiOrder[];
	loading: boolean;
	loadError: string;
	statusSyncMessage: string;
	productionBefore: number | null;
	productionWarning: string;
	statusSyncing: boolean;
	pendingStatusCount: number;
	activeTab: PreparationState;
	tabCounts: OrderQueueCounts | null;
	tabCountsCached: boolean;
	hasMore: boolean;
	nextCursor: string | null;
	syncing: Record<string, boolean>;
	serverCounts: OrderQueueCounts | null;
	serverViewReady: boolean;
	loadedScope: string;
	loadGen: number;
	readonly started: boolean;
	readonly kioskOnly: boolean;
	readonly kioskSession: ReturnType<typeof watchKioskQueueSession> | undefined;
	readonly loadedDtos: Map<PreparationState, OrderQueueItem[]>;
	currentBranch(): string | null;
	currentUserId(): string | null;
	viewIsCurrent(gen: number, tab: PreparationState, branch: string, userId: string): boolean;
	handleReload(): void;
}

export function createOrderQueueView(s: OrderQueueStateContext) {
	let productionGen = 0;

	function loadedServerItems(): OrderQueueItem[] {
		return s.loadedDtos.get(s.activeTab) ?? [];
	}

	async function rebuildVisible(): Promise<void> {
		const branch = s.currentBranch();
		const userId = s.currentUserId();
		if (!branch || !userId) {
			s.items = [];
			return;
		}
		if (s.kioskOnly || (browser && !navigator.onLine)) {
			await loadFromLocal(s.activeTab, s.loadGen, branch, userId);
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
		if (s.currentBranch() === branch && s.currentUserId() === userId) {
			s.items = merged.filter((card) => card.preparation_state === s.activeTab);
			updateCounts(overlay, userId);
			s.pendingStatusCount = overlay.intents.filter((i) => i.userId === userId).length;
		}
	}

	function updateCounts(overlay: Awaited<ReturnType<typeof productionOverlay>>, userId: string) {
		s.tabCounts = s.serverCounts ? { ...s.serverCounts } : null;
		s.tabCountsCached = overlay.cards.length > 0 || s.productionBefore !== null;
		if (!s.tabCounts) return;
		const seen = new Map(
			[...s.loadedDtos.values()].flat().map((row) => [row.idempotency_key, row])
		);
		const desired = new Map(
			overlay.intents.filter((i) => i.userId === userId).map((i) => [i.idempotency_key, i.target])
		);
		for (const card of overlay.cards) {
			const official = seen.get(card.idempotency_key);
			const state = desired.get(card.idempotency_key) ?? card.preparation_state;
			if (!official) s.tabCounts[state]++;
			else if (
				official.preparation_revision === 0 &&
				official.preparation_state === 'processing' &&
				state === 'done' &&
				s.tabCounts.processing > 0
			) {
				s.tabCounts.processing--;
				s.tabCounts.done++;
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
		if (!s.viewIsCurrent(gen, tab, branch, userId)) return;
		if (page.production) {
			rememberProduction({ branch, userId }, page.production);
			s.productionBefore = page.production.before;
			s.productionWarning = '';
		} else if (page.production === null)
			s.productionWarning = 'Pesanan koordinator belum dapat diperiksa.';
		const previous = append ? (s.loadedDtos.get(tab) ?? []) : [];
		const loaded = append ? mergePages(previous, page.items) : page.items;
		const pendings = (await getPendingTransactions()) as Array<Record<string, unknown>>;
		const intents = await loadStatusIntents(branch);
		if (!s.viewIsCurrent(gen, tab, branch, userId)) return;
		if (tab !== 'done') {
			const otherTab = tab === 'pending' ? 'processing' : 'pending';
			const otherItems = (s.loadedDtos.get(otherTab) ?? []).filter(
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
				isCurrent: () => s.viewIsCurrent(gen, tab, branch, userId)
			}).catch(() => {});
			if (!s.viewIsCurrent(gen, tab, branch, userId)) return;
		}
		const overlay = await productionOverlay({ branch, userId }, intents);
		const projection = await includeLegacyIntentCards(loaded, overlay.intents, branch, userId);
		if (!s.viewIsCurrent(gen, tab, branch, userId)) return;
		const merged = mergeQueueWithLocal(
			projection,
			pendings,
			overlay.intents,
			branch,
			userId,
			overlay.cards
		).filter((card) => card.preparation_state === tab);
		if (!s.viewIsCurrent(gen, tab, branch, userId)) return;
		s.loadedDtos.set(tab, loaded);
		s.serverCounts = page.counts ?? null;
		updateCounts(overlay, userId);
		s.serverViewReady = true;
		s.items = merged;
		s.pendingStatusCount = overlay.intents.filter((i) => i.userId === userId).length;
		s.hasMore = page.hasMore;
		s.nextCursor = page.nextCursor;
		void orderQueueBadge.fromPage(page.pending_count, page.production);
	}

	async function loadFromLocal(
		tab: PreparationState,
		gen: number,
		branch: string,
		userId: string
	): Promise<void> {
		const snapshot = s.kioskOnly ? null : await loadQueueSnapshot(branch, userId);
		const pendingTransactions = s.kioskOnly ? [] : await getPendingTransactions();
		const intents = await loadStatusIntents(branch);
		const overlay = await productionOverlay(
			{ branch, userId },
			s.kioskOnly ? intents.filter((intent) => intent.card?.production) : intents
		);
		if (!s.viewIsCurrent(gen, tab, branch, userId)) return;
		const merged = mergeQueueWithLocal(
			snapshot?.items ?? [],
			pendingTransactions as Array<Record<string, unknown>>,
			overlay.intents,
			branch,
			userId,
			overlay.cards
		);
		s.tabCounts = null;
		s.tabCountsCached = true;
		if (snapshot || merged.length > 0) {
			s.tabCounts = { pending: 0, processing: 0, done: 0 };
			for (const card of merged) s.tabCounts[card.preparation_state]++;
		}
		s.items = merged.filter((card) => card.preparation_state === tab);
		s.serverViewReady = false;
		s.pendingStatusCount = overlay.intents.filter((i) => i.userId === userId).length;
		s.hasMore = false;
		s.nextCursor = null;
		if (!s.kioskOnly) void orderQueueBadge.refresh();
	}

	function productionPage(branch: string, userId: string, before?: number | null) {
		return hasManagedCashierSession()
			? deviceProductionPage({ branch, userId }, before)
			: webProductionPage(branch, before);
	}

	// A coordinator signal changes the pending journal only. Avoid rereading D1 on each signal.
	async function refreshProduction() {
		const branch = s.currentBranch(),
			userId = s.currentUserId(),
			tab = s.activeTab,
			gen = s.loadGen;
		if (!branch || !userId || !navigator.onLine || !s.started) return;
		if (s.loading || !s.serverViewReady) return s.handleReload();
		const mine = ++productionGen;
		try {
			const page = await productionPage(branch, userId);
			if (mine !== productionGen || !s.viewIsCurrent(gen, tab, branch, userId)) return;
			rememberProduction({ branch, userId }, page);
			s.productionBefore = page.before;
			s.productionWarning = '';
			await rebuildVisible();
			void orderQueueBadge.refresh();
		} catch {
			if (mine === productionGen && s.viewIsCurrent(gen, tab, branch, userId))
				s.productionWarning = 'Pesanan koordinator belum dapat diperiksa.';
		}
	}

	async function loadEarlierProduction() {
		const branch = s.currentBranch(),
			userId = s.currentUserId(),
			tab = s.activeTab,
			gen = s.loadGen;
		if (!branch || !userId || !s.productionBefore || !navigator.onLine || s.loading) return;
		s.loading = true;
		try {
			const page = await productionPage(branch, userId, s.productionBefore);
			if (!s.viewIsCurrent(gen, tab, branch, userId)) return;
			if (!page) throw new Error('Antrean koordinator belum tersedia.');
			rememberProduction({ branch, userId }, page, true);
			s.productionBefore = page.before;
			await rebuildVisible();
			void orderQueueBadge.refresh();
		} catch (error) {
			if (
				s.kioskOnly &&
				error instanceof KioskSessionExpired &&
				s.viewIsCurrent(gen, tab, branch, userId)
			) {
				s.kioskSession?.invalidate();
				return;
			}
			if (s.viewIsCurrent(gen, tab, branch, userId))
				s.productionWarning = 'Gagal memuat pesanan koordinator. Coba lagi.';
		} finally {
			if (gen === s.loadGen) s.loading = false;
		}
	}

	async function load(tab: PreparationState = s.activeTab, append = false): Promise<void> {
		if (s.kioskOnly && !s.started) return;
		const gen = ++s.loadGen;
		s.loading = true;
		s.loadError = '';
		const branch = s.currentBranch();
		const userId = s.currentUserId();
		if (!branch || !userId) {
			s.items = [];
			s.serverViewReady = false;
			s.tabCounts = null;
			s.pendingStatusCount = 0;
			s.loadError = SESSION_STATUS_MESSAGE;
			s.loading = false;
			return;
		}
		const key = scopeKey(branch, userId);
		if (s.loadedScope && s.loadedScope !== key) {
			s.productionBefore = null;
			s.productionWarning = '';
			s.serverCounts = null;
			s.tabCounts = null;
			s.loadedDtos.clear();
			s.serverViewReady = false;
			s.items = [];
			s.nextCursor = null;
			s.hasMore = false;
		}
		s.loadedScope = key;
		const previousPagination = { hasMore: s.hasMore, nextCursor: s.nextCursor };
		try {
			if (s.kioskOnly) {
				if (navigator.onLine) {
					const page = await deviceProductionPage({ branch, userId }).catch((error: unknown) => {
						if (error instanceof KioskSessionExpired) throw error;
						return null;
					});
					if (!s.viewIsCurrent(gen, tab, branch, userId)) return;
					if (page) {
						rememberProduction({ branch, userId }, page);
						s.productionBefore = page.before;
						s.productionWarning = '';
					} else s.productionWarning = 'Pesanan koordinator belum dapat diperiksa.';
				}
				await loadFromLocal(tab, gen, branch, userId);
			} else if (!browser || navigator.onLine) {
				await loadFromServer(tab, append ? s.nextCursor : null, append, gen, branch, userId);
			} else {
				await loadFromLocal(tab, gen, branch, userId);
			}
		} catch (err) {
			if (gen !== s.loadGen) return;
			if (s.kioskOnly && err instanceof KioskSessionExpired) {
				s.kioskSession?.invalidate();
				return;
			}
			s.loadError = err instanceof Error ? err.message : 'Gagal memuat Antrean';
			if (s.kioskOnly) {
				s.statusSyncMessage = STATUS_STORAGE_MESSAGE;
				s.pendingStatusCount = -1;
			} else if (browser) {
				if (navigator.onLine && (hasManagedCashierSession() || s.productionBefore !== null)) {
					const pending = await productionPage(branch, userId).catch(() => null);
					if (!s.viewIsCurrent(gen, tab, branch, userId)) return;
					if (pending) {
						rememberProduction({ branch, userId }, pending);
						s.productionBefore = pending.before;
						s.productionWarning = 'Daftar pusat belum tersedia. Periksa status sinkronisasi.';
					}
				}
				try {
					await loadFromLocal(tab, gen, branch, userId);
					if (s.viewIsCurrent(gen, tab, branch, userId)) {
						s.hasMore = previousPagination.hasMore;
						s.nextCursor = previousPagination.nextCursor;
					}
				} catch (localError) {
					s.loadError = localError instanceof Error ? localError.message : STATUS_STORAGE_MESSAGE;
					s.statusSyncMessage = STATUS_STORAGE_MESSAGE;
					s.pendingStatusCount = -1;
				}
			}
		} finally {
			if (gen === s.loadGen) s.loading = false;
		}
	}

	return {
		load,
		rebuildVisible,
		refreshProduction,
		loadEarlierProduction
	};
}
