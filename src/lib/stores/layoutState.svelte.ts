import { isOwnerRole } from '$lib/utils/roles';
import { page } from '$app/state';
import { userRole } from '$lib/stores/userRole.svelte';
import { readOfflineSessionSnapshot } from '$lib/auth/offlineSession';
import { productService } from '$lib/services/productService';
import { dashboardService } from '$lib/services/dashboardService';
import { syncPendingTransactions } from '$lib/services/offlineSync';
import {
	getPendingTransactions,
	removePendingTransaction,
	retryFailedPendingTransactions,
	retryPendingTransaction
} from '$lib/utils/offline';
import { pendingForOperator, type PendingTransaction } from '$lib/utils/offlineQueue';
import type { Workbox } from 'workbox-window';
import { showToast } from '$lib/stores/toastState.svelte';
import { createPwaUpdater, startPwaUpdateChecks, type PwaUpdateState } from '$lib/utils/pwaUpdater';

export function createLayoutState(canPrefetchPrivateData: () => boolean) {
	// ── Offline / pending sync ────────────────────────────────────────────────
	let hasPrefetchedMenu = false;
	let hasPrefetchedOwnerInsights = false;
	let isOffline = $state(typeof navigator !== 'undefined' ? !navigator.onLine : false);
	let pendingCount = $state(0);
	let pendingFailedCount = $state(0);
	let pendingTransactions = $state<PendingTransaction[]>([]);
	let isPendingSyncing = $state(false);
	let pwaWorkbox: Workbox | null = null;
	let pwaRegistration: ServiceWorkerRegistration | null = null;
	let stopPwaUpdateChecks: (() => void) | null = null;
	let pwaState = $state<PwaUpdateState>('idle');
	const pwaUpdater = createPwaUpdater({
		getWaiting: () => pwaRegistration?.waiting ?? null,
		reload: () => window.location.reload(),
		onState: (next) => (pwaState = next)
	});
	const pwaWaiting = () => pwaUpdater.sync();
	const pwaControlling = () => pwaUpdater.controlled();

	async function updatePending() {
		const rows = await getPendingTransactions();
		const user = readOfflineSessionSnapshot()?.user;
		const pending = pendingForOperator(rows, user);
		pendingTransactions = pending;
		pendingCount = pending.length;
		pendingFailedCount = pending.filter((item) => item.status === 'failed').length;
	}

	async function retryPendingTransactions() {
		if (isOffline || isPendingSyncing) return;
		isPendingSyncing = true;
		try {
			await retryFailedPendingTransactions(['network', 'rate_limit', 'server']);
			await syncPendingTransactions({ force: true });
			await updatePending();
		} finally {
			isPendingSyncing = false;
		}
	}

	async function retryOnePendingTransaction(queueId: string) {
		if (isOffline || isPendingSyncing) return;
		isPendingSyncing = true;
		try {
			await retryPendingTransaction(queueId);
			await syncPendingTransactions({ force: true, queueIds: [queueId] });
			await updatePending();
		} finally {
			isPendingSyncing = false;
		}
	}

	async function removeOnePendingTransaction(queueId: string) {
		const reviewed = pendingTransactions.find((row) => row.queue_id === queueId);
		if (!reviewed || !isOwnerRole(userRole.value)) return;
		try {
			await removePendingTransaction(queueId, reviewed);
		} catch {
			showToast('Antrean belum dihapus. Periksa ulang catatan dan akun pemilik.', 'error');
		}
		await updatePending();
	}

	function scheduleIdleTask(task: () => void, timeout = 1200) {
		const win = window as unknown as {
			requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
		};
		if (typeof win.requestIdleCallback === 'function') {
			win.requestIdleCallback(task, { timeout });
		} else {
			setTimeout(task, timeout);
		}
	}

	function shouldPrefetchOwnerInsights() {
		const role = userRole.value;
		const isOwner = isOwnerRole(role);
		const path = page.url.pathname;
		return isOwner && (path === '/' || path.startsWith('/laporan'));
	}

	async function prefetchMenuData() {
		// POS loads its own catalog; prefetching the web catalog here also wastes D1 quota
		// for a cashier whose sales are handled by the coordinator.
		const path = page.url.pathname;
		if (path === '/pos' || path === '/pos/bayar') return;
		if (hasPrefetchedMenu || !navigator.onLine || !canPrefetchPrivateData()) return;
		hasPrefetchedMenu = true;
		try {
			await Promise.all([
				productService.getProducts(),
				productService.getCategories(),
				productService.getAddOns()
			]);
		} catch {
			// Prefetch is opportunistic; route rendering loads required data on demand.
		}
	}

	async function prefetchOwnerInsights() {
		if (
			hasPrefetchedOwnerInsights ||
			!navigator.onLine ||
			!canPrefetchPrivateData() ||
			!shouldPrefetchOwnerInsights()
		)
			return;
		hasPrefetchedOwnerInsights = true;
		try {
			// Laporan loads its selected range; no page consumes a speculative monthly report.
			await Promise.all([dashboardService.getBestSellers(), dashboardService.getWeeklyIncome()]);
		} catch {
			// Prefetch is opportunistic; route rendering loads required data on demand.
		}
	}

	async function setupPwa() {
		if (!('serviceWorker' in navigator) || !import.meta.env.PROD) return;
		try {
			const { Workbox } = await import('workbox-window');
			const wb = new Workbox('/sw.js');
			pwaWorkbox = wb;
			wb.addEventListener('waiting', pwaWaiting);
			wb.addEventListener('controlling', pwaControlling);
			const registration = await wb.register();
			if (pwaWorkbox !== wb) return;
			pwaRegistration = registration ?? null;
			pwaWaiting();
			if (pwaRegistration) stopPwaUpdateChecks = startPwaUpdateChecks(pwaRegistration);
		} catch (error) {
			console.warn('PWA registration failed:', error);
		}
	}

	let windowListenerDisposers: Array<() => void> = [];

	function schedulePrivatePrefetch() {
		if (!canPrefetchPrivateData()) return;
		scheduleIdleTask(() => {
			void prefetchMenuData();
			void prefetchOwnerInsights();
		});
	}

	function trackConnection() {
		const refresh = () => {
			isOffline = !navigator.onLine;
		};
		window.addEventListener('offline', refresh);
		window.addEventListener('online', refresh);
		refresh();
		return () => {
			window.removeEventListener('offline', refresh);
			window.removeEventListener('online', refresh);
		};
	}

	function setupWindowListeners() {
		for (const disposeListener of windowListenerDisposers) disposeListener();
		windowListenerDisposers = [];

		updatePending();
		schedulePrivatePrefetch();
		const onOnline = () => {
			updatePending();
			schedulePrivatePrefetch();
		};
		const onStorage = () => {
			updatePending();
		};
		const onPendingSynced = (event: Event) => {
			const queued = event instanceof CustomEvent && event.detail?.pendingSync;
			showToast(
				queued
					? 'Catatan diterima kios. Menunggu sinkronisasi ke laporan.'
					: 'Transaksi offline berhasil dikirim ke server!',
				'success'
			);
			updatePending();
		};
		const onPendingSyncStart = () => {
			isPendingSyncing = true;
		};
		const onPendingSyncResult = () => {
			isPendingSyncing = false;
			void updatePending();
		};
		window.addEventListener('online', onOnline);
		window.addEventListener('storage', onStorage);
		window.addEventListener('auth-session-refreshed', onStorage);
		window.addEventListener('selected-branch-changed', onStorage);
		window.addEventListener('pending-synced', onPendingSynced);
		window.addEventListener('pending-sync-start', onPendingSyncStart);
		window.addEventListener('pending-sync-result', onPendingSyncResult);
		window.addEventListener('pending-changed', updatePending);
		windowListenerDisposers.push(
			() => window.removeEventListener('online', onOnline),
			() => window.removeEventListener('storage', onStorage),
			() => window.removeEventListener('auth-session-refreshed', onStorage),
			() => window.removeEventListener('selected-branch-changed', onStorage),
			() => window.removeEventListener('pending-synced', onPendingSynced),
			() => window.removeEventListener('pending-sync-start', onPendingSyncStart),
			() => window.removeEventListener('pending-sync-result', onPendingSyncResult),
			() => window.removeEventListener('pending-changed', updatePending)
		);
	}

	return {
		get isOffline() {
			return isOffline;
		},
		get pendingCount() {
			return pendingCount;
		},
		get pendingFailedCount() {
			return pendingFailedCount;
		},
		get pendingTransactions() {
			return pendingTransactions;
		},
		get isPendingSyncing() {
			return isPendingSyncing;
		},
		get pwaUpdateAvailable() {
			return pwaState !== 'idle';
		},
		get pwaUpdating() {
			return pwaState === 'updating';
		},
		get pwaReloadRequired() {
			return pwaState === 'reload';
		},
		get pwaUpdateDelayed() {
			return pwaState === 'retry';
		},
		updatePwa: () => pwaUpdater.apply(),
		dispose: () => {
			for (const disposeListener of windowListenerDisposers) disposeListener();
			windowListenerDisposers = [];
			pwaWorkbox?.removeEventListener('waiting', pwaWaiting);
			pwaWorkbox?.removeEventListener('controlling', pwaControlling);
			pwaUpdater.dispose();
			stopPwaUpdateChecks?.();
			stopPwaUpdateChecks = null;
			pwaWorkbox = null;
			pwaRegistration = null;
		},
		setupPwa,
		trackConnection,
		setupWindowListeners,
		schedulePrivatePrefetch,
		updatePending,
		retryPendingTransactions,
		retryOnePendingTransaction,
		removeOnePendingTransaction,
		scheduleIdleTask,
		prefetchMenuData,
		prefetchOwnerInsights
	};
}
