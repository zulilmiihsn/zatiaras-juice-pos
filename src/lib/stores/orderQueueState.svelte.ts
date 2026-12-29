import { browser } from '$app/environment';
import { realtimeManager } from '$lib/realtime/realtimeManager';
import { forgetProduction } from '$lib/services/productionClient';
import { type KioskPosSession } from '$lib/services/kioskPosSession';
import { clearOtherQueueSnapshots } from '$lib/utils/orderQueueSnapshot';
import { filterQueueOrders, type UiOrder } from '$lib/utils/orderQueueCards';
import { STATUS_STORAGE_MESSAGE } from '$lib/utils/orderQueueLocal';
import type {
	OrderQueueCounts,
	OrderQueueItem,
	PreparationState
} from '$lib/server/orderQueue/types';
import { orderQueueBadge, type CountSource } from '$lib/stores/orderQueueBadgeState.svelte';
import { watchKioskQueueSession, watchQueueEvents } from './orderQueueLifecycle';
import {
	CONFLICT_STATUS_MESSAGE,
	currentBranch as currentWebBranch,
	currentUserId as currentWebUserId,
	FAILED_STATUS_MESSAGE,
	SESSION_STATUS_MESSAGE
} from '$lib/stores/orderQueueStoreHelpers';
import { createOrderQueueView, type OrderQueueStateContext } from './orderQueueView';
import { createOrderQueueStatusActions } from './orderQueueStatusActions';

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
	let kioskSession: ReturnType<typeof watchKioskQueueSession> | undefined;
	let serverCounts: OrderQueueCounts | null = null;
	let tabCounts = $state<OrderQueueCounts | null>(null);
	let tabCountsCached = $state(false);
	let hasMore = $state(false);
	let nextCursor = $state<string | null>(null);
	let syncing = $state<Record<string, boolean>>({});
	let searchKeyword = $state('');
	const filteredItems = $derived(filterQueueOrders(items, searchKeyword));
	let disposers: Array<() => void> = [];
	let started = $state(false);
	let loadGen = 0;
	let loadedScope = '';
	let serverViewReady = false;
	const loadedDtos = new Map<PreparationState, OrderQueueItem[]>();

	const currentBranch = () =>
		kioskOnly ? (kioskSession?.current()?.branch ?? null) : currentWebBranch();
	const currentUserId = () =>
		kioskOnly ? (kioskSession?.current()?.userId ?? null) : currentWebUserId();

	function clearKioskQueue() {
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

	const context: OrderQueueStateContext = {
		get items() {
			return items;
		},
		set items(value) {
			items = value;
		},
		get loading() {
			return loading;
		},
		set loading(value) {
			loading = value;
		},
		get loadError() {
			return loadError;
		},
		set loadError(value) {
			loadError = value;
		},
		get statusSyncMessage() {
			return statusSyncMessage;
		},
		set statusSyncMessage(value) {
			statusSyncMessage = value;
		},
		get productionBefore() {
			return productionBefore;
		},
		set productionBefore(value) {
			productionBefore = value;
		},
		get productionWarning() {
			return productionWarning;
		},
		set productionWarning(value) {
			productionWarning = value;
		},
		get statusSyncing() {
			return statusSyncing;
		},
		set statusSyncing(value) {
			statusSyncing = value;
		},
		get pendingStatusCount() {
			return pendingStatusCount;
		},
		set pendingStatusCount(value) {
			pendingStatusCount = value;
		},
		get activeTab() {
			return activeTab;
		},
		set activeTab(value) {
			activeTab = value;
		},
		get tabCounts() {
			return tabCounts;
		},
		set tabCounts(value) {
			tabCounts = value;
		},
		get tabCountsCached() {
			return tabCountsCached;
		},
		set tabCountsCached(value) {
			tabCountsCached = value;
		},
		get hasMore() {
			return hasMore;
		},
		set hasMore(value) {
			hasMore = value;
		},
		get nextCursor() {
			return nextCursor;
		},
		set nextCursor(value) {
			nextCursor = value;
		},
		get syncing() {
			return syncing;
		},
		set syncing(value) {
			syncing = value;
		},
		get serverCounts() {
			return serverCounts;
		},
		set serverCounts(value) {
			serverCounts = value;
		},
		get serverViewReady() {
			return serverViewReady;
		},
		set serverViewReady(value) {
			serverViewReady = value;
		},
		get loadedScope() {
			return loadedScope;
		},
		set loadedScope(value) {
			loadedScope = value;
		},
		get loadGen() {
			return loadGen;
		},
		set loadGen(value) {
			loadGen = value;
		},
		get started() {
			return started;
		},
		get kioskOnly() {
			return kioskOnly;
		},
		get kioskSession() {
			return kioskSession;
		},
		loadedDtos,
		currentBranch,
		currentUserId,
		viewIsCurrent,
		handleReload
	};
	const { load, rebuildVisible, refreshProduction, loadEarlierProduction } =
		createOrderQueueView(context);
	const { retryStatusSync, setStatus } = createOrderQueueStatusActions(context, {
		load,
		rebuildVisible
	});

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

	function handleReload(): void {
		void load(activeTab);
		if (!kioskOnly) void orderQueueBadge.refresh();
	}

	function start(session?: KioskPosSession): void {
		if (!browser || started) return;
		started = true;
		kioskOnly = Boolean(session);
		const recover = () => {
			if (kioskSession && !kioskSession.current()) kioskSession.invalidate();
			else void retryStatusSync();
		};
		if (session)
			kioskSession = watchKioskQueueSession(session, clearKioskQueue, () => {
				if (navigator.onLine) recover();
			});
		const branch = currentBranch();
		const userId = currentUserId();
		if (!kioskOnly && branch && userId) void clearOtherQueueSnapshots(branch, userId);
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
				realtimeManager.subscribe('buku_kas', handleReload),
				realtimeManager.subscribe('transaksi_kasir', handleReload)
			);
		isOnlineState = navigator.onLine;
		disposers.push(
			watchQueueEvents(
				handleReload,
				recover,
				(online) => {
					isOnlineState = online;
					if (online) recover();
					else if (kioskOnly) handleReload();
				},
				onSyncMessage
			)
		);
		if (navigator.onLine) void retryStatusSync();
		else void load(activeTab);
		if (!kioskOnly) void orderQueueBadge.refresh();
	}

	function dispose(): void {
		loadGen++;
		kioskSession?.dispose();
		kioskSession = undefined;
		forgetProduction();
		productionBefore = null;
		productionWarning = '';
		serverViewReady = false;
		for (const dispose of disposers) dispose();
		disposers = [];
		started = false;
	}

	return {
		get started() {
			return started;
		},
		get kioskOnly() {
			return kioskOnly;
		},
		get productionWarning() {
			return productionWarning;
		},
		get productionBefore() {
			return productionBefore;
		},
		loadEarlierProduction,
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
