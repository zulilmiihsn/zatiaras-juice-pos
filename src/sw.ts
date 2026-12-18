/// <reference lib="webworker" />

import { precacheAndRoute, cleanupOutdatedCaches, getCacheKeyForURL } from 'workbox-precaching';
import { cacheNames } from 'workbox-core';
import { registerRoute } from 'workbox-routing';
import { NetworkOnly, StaleWhileRevalidate } from 'workbox-strategies';
import { ExpirationPlugin } from 'workbox-expiration';
import type { PrecacheEntry } from 'workbox-precaching';
import type { OpsAlertPushMessage, OrderPushMessage } from './lib/types/orderNotifications';
import { offlineSummaryPageForPath } from './lib/auth/offlineSession';
import {
	readNotificationContext,
	consumeOrderNotificationPush,
	acknowledgeNotificationSeen,
	acknowledgeNotificationDelivered,
	clearNotificationContext
} from './lib/utils/orderNotificationLocal';

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<PrecacheEntry | string> };

type ImmutableAssetRoute = {
	condition: {
		urlPattern: { baseURL: string; pathname: string; search: string };
		requestMethod: 'GET';
		requestDestination: 'script' | 'style';
	};
	source: { cacheName: string };
};

// Private API responses never enter runtime caches, even when the URL looks like an image.
registerRoute(({ url }) => /^\/api(?:\/|$)/.test(url.pathname), new NetworkOnly());
const buildAssets = self.__WB_MANIFEST;
precacheAndRoute(buildAssets, {
	urlManipulation: ({ url }) => {
		if (url.pathname === '/antrean' && url.search === '?tab=processing') {
			url.search = '';
			return [url];
		}
		if (url.pathname !== '/offline') return [];
		url.search = '';
		return [url];
	}
});
cleanupOutdatedCaches();

// Hashed modules and styles use their original URL as the Workbox precache key.
// Let browsers with static routing read them without dispatching a fetch event.
self.addEventListener('install', (event) => {
	const install = event as ExtendableEvent & {
		addRoutes?: (routes: ImmutableAssetRoute[]) => Promise<void>;
	};
	if (!install.addRoutes) return;
	const destinations = ['script', 'style'] as const;
	install.waitUntil(
		install.addRoutes(
			destinations.map((requestDestination) => ({
				condition: {
					urlPattern: { baseURL: self.location.origin, pathname: '/_app/immutable/*', search: '' },
					requestMethod: 'GET',
					requestDestination
				},
				source: { cacheName: cacheNames.precache }
			}))
		)
	);
});

async function hasOfflinePosShell() {
	if (!(await caches.has(cacheNames.precache))) return false;
	const cache = await caches.open(cacheNames.precache);
	const keys = new Set((await cache.keys()).map((request) => request.url));
	const assets = buildAssets
		.map((entry) => (typeof entry === 'string' ? entry : entry.url))
		.filter((asset) => /(?:^|\/)_app\/immutable\/.*\.(?:js|css)$/.test(asset));
	return (
		assets.length > 0 &&
		['/pos', '/pos/bayar', '/antrean', ...assets].every((asset) => {
			const key = getCacheKeyForURL(asset);
			return key !== undefined && keys.has(key);
		})
	);
}

// Shell kasir sudah diprecache. Navigasi lain tetap mengutamakan server tanpa menyimpan HTML privat.
registerRoute(
	({ request, url }) => request.mode === 'navigate' && url.origin === self.location.origin,
	async ({ request, url }) => {
		try {
			return await fetch(request);
		} catch {
			const path = url.pathname.replace(/\/$/, '') || '/';
			if (path === '/pengaturan/riwayat' || path === '/pengaturan/kasir/riwayat')
				return Response.redirect(new URL('/offline/struk', url.origin).href);
			const fallback = new URL('/offline', url.origin);
			const view = offlineSummaryPageForPath(path);
			if (view) fallback.searchParams.set('view', view);
			return Response.redirect(fallback.href);
		}
	}
);
registerRoute(
	/\.(?:png|jpg|jpeg|svg|webp|avif)$/,
	new StaleWhileRevalidate({
		cacheName: 'images-cache',
		plugins: [new ExpirationPlugin({ maxEntries: 120, maxAgeSeconds: 60 * 60 * 24 * 14 })]
	})
);
registerRoute(
	/\.(?:woff2?|ttf|otf)$/,
	new StaleWhileRevalidate({
		cacheName: 'fonts-cache',
		plugins: [new ExpirationPlugin({ maxEntries: 40, maxAgeSeconds: 60 * 60 * 24 * 30 })]
	})
);

const notificationTag = 'antrean-order-created';
const queueURL = new URL('/antrean', self.location.origin).href;
const opsAlertTag = 'zatiaras-ops-alert';
const homeURL = new URL('/', self.location.origin).href;

type VisibilityReply = { visible: boolean; queue_visible: boolean };
type VisibilityMessage = VisibilityReply & { context_id: string };
type NotificationReceipt = { context_id: string; event_id: string; sequence: number };
type WorkerCommand = { type: string; context_id?: string; cursor?: number };

function boundedId(value: unknown): value is string {
	if (typeof value !== 'string' || value.length === 0 || value.length > 256) return false;
	for (let index = 0; index < value.length; index++) {
		if (value.charCodeAt(index) < 32) return false;
	}
	return true;
}

function parsePush(value: unknown): OrderPushMessage | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
	const payload = value as Partial<OrderPushMessage>;
	if (
		payload.version !== 1 ||
		payload.type !== 'order_created' ||
		!boundedId(payload.branch) ||
		!boundedId(payload.user_id) ||
		!boundedId(payload.device_id) ||
		!boundedId(payload.event_id) ||
		!boundedId(payload.order_id) ||
		(payload.origin_device_id !== null && !boundedId(payload.origin_device_id)) ||
		typeof payload.sequence !== 'number' ||
		!Number.isSafeInteger(payload.sequence) ||
		payload.sequence <= 0 ||
		typeof payload.sound_enabled !== 'boolean'
	)
		return null;
	return payload as OrderPushMessage;
}

function parseOpsAlert(value: unknown): OpsAlertPushMessage | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
	const payload = value as Partial<OpsAlertPushMessage>;
	if (
		payload.version !== 1 ||
		payload.type !== 'ops_alert' ||
		!boundedId(payload.branch) ||
		!boundedId(payload.user_id) ||
		!boundedId(payload.device_id) ||
		typeof payload.summary !== 'string' ||
		payload.summary.length === 0 ||
		payload.summary.length > 300
	)
		return null;
	return payload as OpsAlertPushMessage;
}

/** Alert hanya tampil di perangkat dan akun yang sama dengan registrasi aktif perangkat ini. */
async function receiveOpsAlert(payload: OpsAlertPushMessage): Promise<void> {
	const context = await readNotificationContext();
	if (
		!context ||
		context.device_id !== payload.device_id ||
		context.branch !== payload.branch ||
		context.user_id !== payload.user_id
	)
		return;
	await self.registration.showNotification('Peringatan sistem', {
		body: payload.summary,
		icon: '/img/192x192.png',
		badge: '/img/144x144.png',
		tag: opsAlertTag
	});
}

async function appWindows(): Promise<WindowClient[]> {
	const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
	return windows.filter((client) => new URL(client.url).origin === self.location.origin);
}

function queryVisibility(
	client: WindowClient,
	contextId: string,
	payload: OrderPushMessage
): Promise<VisibilityReply> {
	let resolve!: (reply: VisibilityReply) => void;
	const promise = new Promise<VisibilityReply>((settle) => {
		resolve = settle;
	});
	const channel = new MessageChannel();
	let settled = false;
	const finish = (reply: VisibilityReply) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		channel.port1.close();
		channel.port2.close();
		resolve(reply);
	};
	const timer = setTimeout(() => finish({ visible: false, queue_visible: false }), 500);
	channel.port1.onmessage = (event: MessageEvent<unknown>) => {
		if (typeof event.data !== 'object' || event.data === null) {
			finish({ visible: false, queue_visible: false });
			return;
		}
		const reply = event.data as Partial<VisibilityMessage>;
		const visible =
			reply.context_id === contextId &&
			reply.visible === true &&
			client.visibilityState === 'visible';
		finish({
			visible,
			queue_visible:
				visible &&
				reply.queue_visible === true &&
				/^\/antrean(?:\/|$)/.test(new URL(client.url).pathname)
		});
	};
	try {
		client.postMessage(
			{
				type: 'ANTREAN_QUERY_VISIBILITY',
				context_id: contextId,
				event_id: payload.event_id,
				sequence: payload.sequence
			},
			[channel.port2]
		);
	} catch {
		// A window may close while its reply is pending; it cannot own foreground delivery.
		finish({ visible: false, queue_visible: false });
	}
	return promise;
}

async function closeNotifications(
	contextId: string,
	cursor = Number.MAX_SAFE_INTEGER
): Promise<void> {
	for (const notification of await self.registration.getNotifications({ tag: notificationTag })) {
		const value: unknown = notification.data;
		if (typeof value !== 'object' || value === null) continue;
		const receipt = value as Partial<NotificationReceipt>;
		if (
			receipt.context_id === contextId &&
			(cursor === Number.MAX_SAFE_INTEGER ||
				(typeof receipt.sequence === 'number' && receipt.sequence <= cursor))
		)
			notification.close();
	}
}

async function receivePush(payload: OrderPushMessage): Promise<void> {
	// Persist receipt before display. A retry after a crash may refresh the same tag silently.
	const receipt = await consumeOrderNotificationPush(payload);
	const captured = receipt.context ?? (await readNotificationContext());
	if (
		!captured ||
		captured.device_id !== payload.device_id ||
		captured.branch !== payload.branch ||
		captured.user_id !== payload.user_id ||
		captured.seen_cursor >= payload.sequence ||
		payload.origin_device_id === captured.device_id
	)
		return;
	const windows = await appWindows();
	const visibility = await Promise.all(
		windows.map((client) => queryVisibility(client, captured.context_id, payload))
	);
	for (const client of windows) client.postMessage({ type: 'ANTREAN_PUSH', payload });
	const current = await readNotificationContext();
	if (
		!current ||
		current.context_id !== captured.context_id ||
		current.seen_cursor >= payload.sequence
	)
		return;
	const foreground = visibility.some((reply) => reply.visible);
	const newest = current.events[current.events.length - 1];
	const sequence = Math.max(payload.sequence, newest?.sequence ?? 0);
	const options: NotificationOptions & { renotify: boolean } = {
		body: 'Ada pesanan baru untuk disiapkan. Buka Antrean untuk melihatnya.',
		icon: '/img/192x192.png',
		badge: '/img/144x144.png',
		tag: notificationTag,
		renotify: receipt.accepted && !foreground,
		silent: !current.sound_enabled || foreground || !receipt.accepted,
		data: {
			context_id: captured.context_id,
			event_id: newest && newest.sequence > payload.sequence ? newest.event_id : payload.event_id,
			sequence
		}
	};
	// userVisibleOnly also applies in foreground. Suppress unnecessary delivery at the server,
	// not by swallowing a genuine push; foreground/duplicate notices do not add another sound.
	await self.registration.showNotification('Pesanan baru', options);
	await acknowledgeNotificationDelivered(captured.context_id, payload.sequence);
	if (visibility.some((reply) => reply.queue_visible)) {
		await acknowledgeNotificationSeen(captured.context_id, payload.sequence);
		await closeNotifications(captured.context_id, payload.sequence);
	}
	try {
		const afterDisplay = await readNotificationContext();
		if (
			!afterDisplay ||
			afterDisplay.context_id !== captured.context_id ||
			afterDisplay.seen_cursor >= sequence
		) {
			await closeNotifications(captured.context_id, sequence);
		}
	} catch {
		// Storage cannot stay locked over display; remove a notice that raced with revocation.
		await closeNotifications(captured.context_id, sequence);
	}
}

self.addEventListener('push', (event) => {
	event.waitUntil(
		(async () => {
			try {
				const raw: unknown = event.data?.json();
				const payload = parsePush(raw);
				if (payload) await receivePush(payload);
				const alert = payload ? null : parseOpsAlert(raw);
				if (alert) await receiveOpsAlert(alert);
			} catch {
				// Missing/corrupt storage, malformed payload, or denied OS permission must never leak a generic popup.
				// Durable server feed and persisted receipts reconcile on the next authenticated foreground session.
			}
		})()
	);
});

self.addEventListener('notificationclick', (event) => {
	if (event.notification.tag === opsAlertTag) {
		event.notification.close();
		event.waitUntil(
			(async () => {
				const existing = (await appWindows())[0];
				if (existing) await existing.focus();
				else await self.clients.openWindow(homeURL);
			})()
		);
		return;
	}
	if (event.notification.tag !== notificationTag) return;
	event.notification.close();
	event.waitUntil(
		(async () => {
			const windows = await appWindows();
			const existing =
				windows.find((client) => /^\/antrean(?:\/|$)/.test(new URL(client.url).pathname)) ??
				windows[0];
			if (existing) {
				await existing.navigate(queueURL);
				await existing.focus();
			} else {
				await self.clients.openWindow(queueURL);
			}
			// Clicking is not a seen acknowledgment; only the visible authenticated page can do that.
		})()
	);
});

self.addEventListener('message', (event) => {
	const value: unknown = event.data;
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
	const message = value as Partial<WorkerCommand>;
	if (message.type === 'POS_OFFLINE_SHELL') {
		const reply = event.ports[0];
		if (reply)
			event.waitUntil(
				hasOfflinePosShell()
					.catch(() => false)
					.then((ready) => reply.postMessage(ready))
			);
		return;
	}
	if (message.type === 'SKIP_WAITING') {
		// Keep prompt semantics: an update activates only after the existing updater asks for it.
		event.waitUntil(self.skipWaiting());
		return;
	}
	if (
		!event.source ||
		!('url' in event.source) ||
		new URL(event.source.url).origin !== self.location.origin
	)
		return;
	if (message.type === 'ANTREAN_CAPABILITIES') {
		event.ports[0]?.postMessage({ type: 'ANTREAN_CAPABILITIES', version: 1 });
		return;
	}
	if (!boundedId(message.context_id)) return;
	const contextId = message.context_id;
	if (message.type === 'ANTREAN_CONTEXT_CLEAR') {
		event.waitUntil(
			(async () => {
				try {
					await clearNotificationContext(contextId);
				} finally {
					// OS cleanup still runs if IndexedDB has become unavailable.
					await closeNotifications(contextId);
				}
			})()
		);
	} else if (
		message.type === 'ANTREAN_CLOSE_NOTIFICATIONS' &&
		typeof message.cursor === 'number' &&
		Number.isSafeInteger(message.cursor) &&
		message.cursor >= 0
	) {
		event.waitUntil(closeNotifications(contextId, message.cursor));
	}
});
