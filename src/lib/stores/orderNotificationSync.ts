// Sinkronisasi notifikasi Antrean dengan server: sesi, perangkat, halaman, dan konfirmasi.
import {
	acknowledgeNotificationDelivered,
	consumeOrderNotificationPage,
	readNotificationContext
} from '$lib/utils/orderNotificationLocal';
import type { ActiveOrderNotificationContext } from '$lib/utils/orderNotificationLocal';
import {
	fetchNotificationPage,
	getNotificationScope,
	notificationRegistration,
	notificationScopeMatches,
	registerNotificationDevice,
	sendNotificationAcknowledgement,
	verifyNotificationSession
} from '$lib/services/orderNotificationService';
import { readOfflineSessionSnapshot } from '$lib/auth/offlineSession';
import { clearUserRole, setUserRole } from '$lib/stores/userRole.svelte';
import { inspectPushReadiness } from '$lib/stores/orderNotificationPush';
import {
	acknowledgeVisible,
	announce,
	loadLocal,
	runtime
} from '$lib/stores/orderNotificationRuntime.svelte';

let reconcileFlight: Promise<void> | null = null;
let reconcileAgain = false;

function synchronizeSessionRole() {
	const snapshot = readOfflineSessionSnapshot();
	if (snapshot && typeof snapshot.user.role === 'string')
		setUserRole(snapshot.user.role, snapshot.user);
	else clearUserRole();
}

export async function refreshPushReadiness(): Promise<ServiceWorkerRegistration | undefined> {
	const generation = runtime.disposedGeneration;
	const result = await inspectPushReadiness();
	runtime.pushReady = result.pushReady;
	runtime.notificationPermission = result.permission;
	if (!result.pushReady) {
		runtime.pushActive = false;
		runtime.workerReady = false;
		return;
	}
	if (result.pushConfig !== null) runtime.pushConfig = result.pushConfig;
	if (!runtime.running || generation !== runtime.disposedGeneration) return result.registration;
	runtime.workerReady = result.workerReady;
	runtime.pushActive = notificationRegistration.push_active && result.subscribed;
	return result.registration;
}

export async function reconcile(): Promise<void> {
	if (!runtime.running) return;
	if (reconcileFlight) {
		reconcileAgain = true;
		return reconcileFlight;
	}
	const generation = runtime.disposedGeneration;
	const job = (async () => {
		do {
			reconcileAgain = false;
			try {
				await loadLocal();
				if (!runtime.running || generation !== runtime.disposedGeneration) return;
				const scopeBefore = getNotificationScope();
				if (!scopeBefore) {
					runtime.validatedScope = null;
					synchronizeSessionRole();
					runtime.context = null;
					runtime.status = 'Masuk kembali untuk menerima notifikasi Antrean.';
					return;
				}
				if (!navigator.onLine) {
					runtime.validatedScope = scopeBefore;
					await loadLocal();
					await acknowledgeVisible();
					runtime.status =
						'Offline: notifikasi baru menunggu koneksi. Suara lokal tetap mengikuti perangkat ini.';
					return;
				}
				const scope = await verifyNotificationSession();
				if (!runtime.running || generation !== runtime.disposedGeneration) return;
				if (
					!scope ||
					scope.branch !== scopeBefore.branch ||
					scope.user_id !== scopeBefore.user_id
				) {
					runtime.validatedScope = null;
					synchronizeSessionRole();
					await loadLocal();
					reconcileAgain = Boolean(scope);
					runtime.status = scope
						? 'Memeriksa sesi baru…'
						: 'Masuk kembali untuk menerima notifikasi Antrean.';
					continue;
				}
				runtime.validatedScope = scope;
				runtime.context = await registerNotificationDevice();
				runtime.pushActive = notificationRegistration.push_active;
				if (
					!runtime.context ||
					!notificationScopeMatches(runtime.context) ||
					generation !== runtime.disposedGeneration
				)
					return;
				if (runtime.pushReady && !runtime.pushConfig)
					void refreshPushReadiness().catch(() => {
						runtime.pushConfig = null;
					});
				let hasMore = true;
				while (hasMore && runtime.running && generation === runtime.disposedGeneration) {
					const captured: ActiveOrderNotificationContext = runtime.context;
					const page = await fetchNotificationPage(captured);
					if (!notificationScopeMatches(captured) || generation !== runtime.disposedGeneration)
						return;
					const current = await readNotificationContext();
					if (current?.context_id !== captured.context_id) return;
					runtime.context = await consumeOrderNotificationPage(
						captured.context_id,
						page.items,
						page.next_cursor
					);
					if (!runtime.context) return;
					if (page.has_more && page.next_cursor <= captured.read_cursor)
						throw new Error('Kursor notifikasi tidak bergerak. Coba lagi.');
					hasMore = page.has_more;
				}
				await acknowledgeVisible();
				if (
					runtime.context?.events.length &&
					runtime.queueAccessible &&
					document.visibilityState === 'visible'
				) {
					let cursor = runtime.context.delivered_cursor;
					for (const event of runtime.context.events) cursor = Math.max(cursor, event.sequence);
					runtime.context = await acknowledgeNotificationDelivered(
						runtime.context.context_id,
						cursor
					);
				}
				if (runtime.context && runtime.lastAckSeen !== runtime.context.seen_cursor) {
					const captured = runtime.context;
					const cursor = captured.seen_cursor;
					await sendNotificationAcknowledgement(captured, cursor, 'seen');
					if (
						generation === runtime.disposedGeneration &&
						runtime.context?.context_id === captured.context_id
					)
						runtime.lastAckSeen = Math.max(runtime.lastAckSeen, cursor);
				}
				if (runtime.context && runtime.lastAckDelivered !== runtime.context.delivered_cursor) {
					const captured = runtime.context;
					const cursor = captured.delivered_cursor;
					await sendNotificationAcknowledgement(captured, cursor, 'delivered');
					if (
						generation === runtime.disposedGeneration &&
						runtime.context?.context_id === captured.context_id
					)
						runtime.lastAckDelivered = Math.max(runtime.lastAckDelivered, cursor);
				}
				if (
					!runtime.running ||
					generation !== runtime.disposedGeneration ||
					!runtime.context ||
					!notificationScopeMatches(runtime.context)
				)
					return;
				runtime.error = '';
				runtime.status = 'Notifikasi dalam aplikasi siap untuk cabang sesi ini.';
				announce();
			} catch (cause) {
				runtime.error =
					cause instanceof Error ? cause.message : 'Notifikasi perangkat belum tersedia.';
				try {
					await loadLocal();
				} catch {
					runtime.context = null;
					runtime.status = 'Penyimpanan perangkat tidak tersedia. Notifikasi belum siap.';
				}
			}
		} while (reconcileAgain && runtime.running && generation === runtime.disposedGeneration);
	})();
	reconcileFlight = job;
	try {
		await job;
	} finally {
		if (reconcileFlight === job) {
			reconcileFlight = null;
			if (reconcileAgain && runtime.running) void reconcile();
		}
	}
}
