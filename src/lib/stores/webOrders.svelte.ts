import { subscribeToRealtimeTable } from '$lib/realtime/durableObjectClient';
import {
	actOnWebOrder,
	fetchWebOrders,
	type WebOrder,
	type WebOrderAction
} from '$lib/services/webOrderService';
import { orderNotifications } from './orderNotificationState.svelte';

// One queue per signed-in operator. Route changes keep the subscription and the last snapshot.
let current = $state.raw<ReturnType<typeof createQueue> | null>(null);
export const webOrders = {
	get current() {
		return current;
	},
	start(identity: string) {
		const queue = createQueue(identity);
		current = queue;
		return () => {
			queue.stop();
			if (current === queue) current = null;
		};
	}
};

function createQueue(identity: string) {
	const POLL_MS = 15000;
	let enabled = $state(false);
	let unavailable = $state(false);
	let orders = $state<WebOrder[]>([]);
	let contacts = $state.raw<Record<string, string>>({});
	let busyId = $state<string | null>(null);
	let message = $state<string | null>(null);
	let read: AbortController | null = null;
	let dirty = false;
	let disposed = false;
	let refreshTimer: ReturnType<typeof setTimeout> | undefined;

	let initialized = false;
	function arrivalKey(order: WebOrder) {
		return order.state === 'PENDING_APPROVAL' ? `review:${order.id}` : order.id;
	}

	function display(next: WebOrder[]) {
		const previous = orders;
		orders = next;
		if (initialized) {
			const currentKeys = new Set(previous.map(arrivalKey));
			const added = next.map(arrivalKey).filter((key) => !currentKeys.has(key));
			if (!next.length) orderNotifications.stopIncoming();
			if (added.length)
				void orderNotifications.webArrival(
					identity,
					added,
					() => !disposed && orders.some((order) => added.includes(arrivalKey(order)))
				);
		}
		initialized = true;
	}
	// Coalesce connection, focus and WebSocket events; retain an invalidation during a read.
	function refresh() {
		if (disposed || document.hidden || !navigator.onLine) return;
		dirty = true;
		if (read || busyId || refreshTimer) return;
		refreshTimer = setTimeout(() => {
			refreshTimer = undefined;
			void load();
		}, 100);
	}

	async function load() {
		if (disposed || document.hidden || !navigator.onLine || busyId || read) return;
		dirty = false;
		const controller = new AbortController();
		read = controller;
		const timeout = setTimeout(() => controller.abort(), 10000);
		try {
			const data = await fetchWebOrders(controller.signal);
			if (read !== controller) return;
			if (!data) {
				unavailable = true;
				return;
			}
			enabled = data.enabled;
			unavailable = data.unavailable;
			contacts = enabled && !unavailable ? (data.contacts ?? {}) : {};
			if (!unavailable) display(enabled ? data.orders : []);
		} catch (error) {
			if (read !== controller) return;
			console.warn('[antrean-web] gagal memuat pesanan web', error);
			unavailable = true;
		} finally {
			clearTimeout(timeout);
			if (read === controller) {
				read = null;
				if (dirty) refresh();
			}
		}
	}

	async function act(
		order: WebOrder,
		action: WebOrderAction,
		onAccepted?: () => void,
		verifiedKioskPayTotal?: number
	) {
		if (disposed || busyId) return;
		read?.abort();
		read = null;
		busyId = order.id;
		orderNotifications.stopIncoming();
		message = null;
		try {
			const result = await actOnWebOrder(order.id, action, verifiedKioskPayTotal);
			if (!result.ok) {
				message = result.message;
				return;
			}
			if (disposed) return;
			display(orders.filter((candidate) => candidate.id !== order.id));
			if (result.webSynced === false) {
				message = `Penjualan ${order.id} sudah tercatat. Status web belum sinkron. Periksa antrean dan jangan tagih ulang.`;
			}
			if (action === 'terima') onAccepted?.();
		} catch (error) {
			console.warn('[antrean-web] aksi gagal', error);
			message = 'Tidak bisa menghubungi server. Coba lagi.';
		} finally {
			busyId = null;
			refresh();
		}
	}

	const unsubscribe = subscribeToRealtimeTable('web_orders', refresh);
	const timer = window.setInterval(() => {
		if (enabled || unavailable || !initialized) refresh();
	}, POLL_MS);
	window.addEventListener('realtime-connected', refresh);
	window.addEventListener('online', refresh);
	window.addEventListener('focus', refresh);
	document.addEventListener('visibilitychange', refresh);
	refresh();
	return {
		contactFor(id: string) {
			return enabled && !unavailable ? contacts[id] : undefined;
		},
		get orders() {
			return orders;
		},
		get enabled() {
			return enabled;
		},
		get unavailable() {
			return unavailable;
		},
		get message() {
			return message;
		},
		get busyId() {
			return busyId;
		},
		refresh,
		act,
		stop() {
			disposed = true;
			orderNotifications.stopIncoming();
			read?.abort();
			read = null;
			clearTimeout(refreshTimer);
			window.clearInterval(timer);
			unsubscribe?.();
			window.removeEventListener('realtime-connected', refresh);
			window.removeEventListener('online', refresh);
			window.removeEventListener('focus', refresh);
			document.removeEventListener('visibilitychange', refresh);
		}
	};
}
