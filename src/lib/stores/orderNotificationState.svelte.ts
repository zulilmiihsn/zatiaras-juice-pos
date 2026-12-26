import { realtimeManager } from '$lib/realtime/realtimeManager';
import {
	acknowledgeNotificationDelivered,
	acknowledgeNotificationSeen,
	claimNotificationAlarm,
	claimWebOrderChime,
	clearNotificationContext,
	consumeOrderNotificationPage,
	hasVisibleNotificationQueue,
	readNotificationContext,
	readNotificationSound,
	saveNotificationSound,
	updateNotificationQueueVisibility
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
import type { NotificationScope } from '$lib/services/orderNotificationService';
import type { OrderNotificationConfig } from '$lib/types/orderNotifications';
import { readOfflineSessionSnapshot } from '$lib/auth/offlineSession';
import { clearUserRole, setUserRole } from '$lib/stores/userRole.svelte';
import { createOrderNotificationAudio } from '$lib/stores/orderNotificationAudio';
import {
	currentNotificationPermission,
	inspectPushReadiness,
	subscribeOrderPush,
	unsubscribeOrderPush
} from '$lib/stores/orderNotificationPush';

let context = $state<ActiveOrderNotificationContext | null>(null);
// null = preferensi perangkat belum terbaca; UI tidak boleh menebak default.
let soundEnabled = $state<boolean | null>(null);
// Baris preferensi rusak/IDB gagal: switch tetap bisa dipakai untuk menimpa.
let soundUnreadable = $state(false);
let audioReady = $state(false);
let pushActive = $state(false);
let pushReady = $state(false);
let workerReady = $state(false);
let pushConfig = $state<OrderNotificationConfig | null>(null);
let notificationPermission = $state<NotificationPermission | 'unsupported'>('unsupported');
let busy = $state(false);
let error = $state('');
let status = $state('Memeriksa kesiapan perangkat…');

let ringBusy = false;
let channel: BroadcastChannel | null = null;
let running = false;
let validatedScope: NotificationScope | null = null;
let disposedGeneration = 0;
let reconcileFlight: Promise<void> | null = null;
let reconcileAgain = false;
let clientId = '';
let currentPath = '';
let queueAccessible = false;
let lastRing = 0;
let lastAckSeen = -1;
let lastAckDelivered = -1;

const audioController = createOrderNotificationAudio((ready) => {
	audioReady = ready;
});

function visibleQueue(): boolean {
	return (
		queueAccessible &&
		/^\/antrean(?:\/|$)/.test(currentPath) &&
		document.visibilityState === 'visible'
	);
}

function announce() {
	channel?.postMessage({ type: 'changed' });
}

async function unlockAudio(): Promise<void> {
	const generation = disposedGeneration;
	await audioController.unlock(() => running && generation === disposedGeneration);
}

async function loadLocal(): Promise<void> {
	try {
		soundEnabled = await readNotificationSound();
		soundUnreadable = false;
	} catch {
		soundEnabled = null;
		soundUnreadable = true;
	}
	const local = await readNotificationContext();
	const scope = getNotificationScope();
	if (local && !notificationScopeMatches(local, scope)) {
		await clearNotificationContext(local.context_id);
		navigator.serviceWorker?.controller?.postMessage({
			type: 'ANTREAN_CONTEXT_CLEAR',
			context_id: local.context_id
		});
		context = null;
		pushActive = false;
		audioController.stop();
		announce();
		return;
	}
	if (
		!validatedScope ||
		!scope ||
		validatedScope.expires_at <= Date.now() ||
		validatedScope.branch !== scope.branch ||
		validatedScope.user_id !== scope.user_id
	) {
		context = null;
		pushActive = false;
		audioController.stop();
		return;
	}
	if (context?.context_id !== local?.context_id) {
		lastAckSeen = -1;
		lastAckDelivered = -1;
	}
	context = local;
	if (!local) pushActive = false;
	if (!soundEnabled) audioController.stop();
	else if (!context?.events.length) audioController.stop(false);
}

async function acknowledgeVisible(): Promise<void> {
	if (!context || !visibleQueue() || !notificationScopeMatches(context)) return;
	audioController.stop(false);
	const captured = context;
	const generation = disposedGeneration;
	let cursor = captured.read_cursor;
	for (const event of captured.events) cursor = Math.max(cursor, event.sequence);
	await updateNotificationQueueVisibility(captured.context_id, clientId, true);
	context = await acknowledgeNotificationSeen(captured.context_id, cursor);
	navigator.serviceWorker?.controller?.postMessage({
		type: 'ANTREAN_CLOSE_NOTIFICATIONS',
		context_id: captured.context_id,
		cursor
	});
	if (cursor > captured.seen_cursor || captured.events.length) {
		announce();
		if (context && navigator.onLine) {
			try {
				await sendNotificationAcknowledgement(captured, cursor, 'seen');
				if (generation === disposedGeneration && context?.context_id === captured.context_id)
					lastAckSeen = Math.max(lastAckSeen, cursor);
			} catch {
				if (generation === disposedGeneration)
					error = 'Antrean telah dibuka di perangkat ini; konfirmasi server menunggu koneksi.';
			}
		}
	}
}

function synchronizeSessionRole() {
	const snapshot = readOfflineSessionSnapshot();
	if (snapshot && typeof snapshot.user.role === 'string')
		setUserRole(snapshot.user.role, snapshot.user);
	else clearUserRole();
}

async function refreshPushReadiness(): Promise<ServiceWorkerRegistration | undefined> {
	const generation = disposedGeneration;
	const result = await inspectPushReadiness();
	pushReady = result.pushReady;
	notificationPermission = result.permission;
	if (!result.pushReady) {
		pushActive = false;
		workerReady = false;
		return;
	}
	if (result.pushConfig !== null) pushConfig = result.pushConfig;
	if (!running || generation !== disposedGeneration) return result.registration;
	workerReady = result.workerReady;
	pushActive = notificationRegistration.push_active && result.subscribed;
	return result.registration;
}

async function reconcile(): Promise<void> {
	if (!running) return;
	if (reconcileFlight) {
		reconcileAgain = true;
		return reconcileFlight;
	}
	const generation = disposedGeneration;
	const job = (async () => {
		do {
			reconcileAgain = false;
			try {
				await loadLocal();
				if (!running || generation !== disposedGeneration) return;
				const scopeBefore = getNotificationScope();
				if (!scopeBefore) {
					validatedScope = null;
					synchronizeSessionRole();
					context = null;
					status = 'Masuk kembali untuk menerima notifikasi Antrean.';
					return;
				}
				if (!navigator.onLine) {
					validatedScope = scopeBefore;
					await loadLocal();
					await acknowledgeVisible();
					status =
						'Offline: notifikasi baru menunggu koneksi. Suara lokal tetap mengikuti perangkat ini.';
					return;
				}
				const scope = await verifyNotificationSession();
				if (!running || generation !== disposedGeneration) return;
				if (
					!scope ||
					scope.branch !== scopeBefore.branch ||
					scope.user_id !== scopeBefore.user_id
				) {
					validatedScope = null;
					synchronizeSessionRole();
					await loadLocal();
					reconcileAgain = Boolean(scope);
					status = scope
						? 'Memeriksa sesi baru…'
						: 'Masuk kembali untuk menerima notifikasi Antrean.';
					continue;
				}
				validatedScope = scope;
				context = await registerNotificationDevice();
				pushActive = notificationRegistration.push_active;
				if (!context || !notificationScopeMatches(context) || generation !== disposedGeneration)
					return;
				if (pushReady && !pushConfig)
					void refreshPushReadiness().catch(() => {
						pushConfig = null;
					});
				let hasMore = true;
				while (hasMore && running && generation === disposedGeneration) {
					const captured: ActiveOrderNotificationContext = context;
					const page = await fetchNotificationPage(captured);
					if (!notificationScopeMatches(captured) || generation !== disposedGeneration) return;
					const current = await readNotificationContext();
					if (current?.context_id !== captured.context_id) return;
					context = await consumeOrderNotificationPage(
						captured.context_id,
						page.items,
						page.next_cursor
					);
					if (!context) return;
					if (page.has_more && page.next_cursor <= captured.read_cursor)
						throw new Error('Kursor notifikasi tidak bergerak. Coba lagi.');
					hasMore = page.has_more;
				}
				await acknowledgeVisible();
				if (context?.events.length && queueAccessible && document.visibilityState === 'visible') {
					let cursor = context.delivered_cursor;
					for (const event of context.events) cursor = Math.max(cursor, event.sequence);
					context = await acknowledgeNotificationDelivered(context.context_id, cursor);
				}
				if (context && lastAckSeen !== context.seen_cursor) {
					const captured = context;
					const cursor = captured.seen_cursor;
					await sendNotificationAcknowledgement(captured, cursor, 'seen');
					if (generation === disposedGeneration && context?.context_id === captured.context_id)
						lastAckSeen = Math.max(lastAckSeen, cursor);
				}
				if (context && lastAckDelivered !== context.delivered_cursor) {
					const captured = context;
					const cursor = captured.delivered_cursor;
					await sendNotificationAcknowledgement(captured, cursor, 'delivered');
					if (generation === disposedGeneration && context?.context_id === captured.context_id)
						lastAckDelivered = Math.max(lastAckDelivered, cursor);
				}
				if (
					!running ||
					generation !== disposedGeneration ||
					!context ||
					!notificationScopeMatches(context)
				)
					return;
				error = '';
				status = 'Notifikasi dalam aplikasi siap untuk cabang sesi ini.';
				announce();
			} catch (cause) {
				error = cause instanceof Error ? cause.message : 'Notifikasi perangkat belum tersedia.';
				try {
					await loadLocal();
				} catch {
					context = null;
					status = 'Penyimpanan perangkat tidak tersedia. Notifikasi belum siap.';
				}
			}
		} while (reconcileAgain && running && generation === disposedGeneration);
	})();
	reconcileFlight = job;
	try {
		await job;
	} finally {
		if (reconcileFlight === job) {
			reconcileFlight = null;
			if (reconcileAgain && running) void reconcile();
		}
	}
}

async function ring(): Promise<void> {
	if (
		ringBusy ||
		!audioReady ||
		!context ||
		!soundEnabled ||
		!context.events.length ||
		context.unacked_until <= Date.now() ||
		!notificationScopeMatches(context) ||
		hasVisibleNotificationQueue(context) ||
		Date.now() - lastRing < 4800
	)
		return;
	ringBusy = true;
	const captured = context;
	const play = async () => {
		const latest = await readNotificationContext();
		if (
			!latest ||
			latest.context_id !== captured.context_id ||
			!notificationScopeMatches(latest) ||
			!latest.sound_enabled ||
			!latest.events.length ||
			hasVisibleNotificationQueue(latest)
		)
			return;
		if (await claimNotificationAlarm(latest.context_id, clientId)) {
			lastRing = Date.now();
			audioController.chime();
		}
	};
	try {
		if (navigator.locks)
			await navigator.locks.request(
				'zatiaras-antrean-chime',
				{ ifAvailable: true },
				async (lock) => {
					if (lock) await play();
				}
			);
		else await play();
	} finally {
		ringBusy = false;
	}
}

export const orderNotifications = {
	stopIncoming: audioController.stopIncoming,
	async webArrival(identity: string, ids: string[], active: () => boolean) {
		// The first web order can arrive before the initial notification sync loads the preference.
		const canPlay = () => running && audioReady && soundEnabled !== false && active();
		if (!canPlay()) return;
		try {
			if (!(await readNotificationSound()) || !canPlay()) return;
			const claimed = await claimWebOrderChime(identity, ids);
			if (claimed && canPlay()) audioController.chime(true);
		} catch {
			// Visual alerts remain available when device storage is inaccessible.
			soundUnreadable = true;
		}
	},
	get context() {
		return context;
	},
	get unseenCount() {
		return context?.events.length ?? 0;
	},
	get soundEnabled() {
		return soundEnabled;
	},
	get soundUnreadable() {
		return soundUnreadable;
	},
	get audioReady() {
		return audioReady;
	},
	get pushActive() {
		return pushActive;
	},
	get pushReady() {
		return pushReady;
	},
	get workerReady() {
		return workerReady;
	},
	get pushConfigured() {
		return pushConfig?.push_configured ?? null;
	},
	get busy() {
		return busy;
	},
	get error() {
		return error;
	},
	get status() {
		return status;
	},
	get permission() {
		return notificationPermission;
	},
	setPage(path: string, accessible: boolean) {
		currentPath = path;
		queueAccessible = accessible;
		if (!running) return;
		void (async () => {
			try {
				if (context)
					await updateNotificationQueueVisibility(context.context_id, clientId, visibleQueue());
				await acknowledgeVisible();
				await reconcile();
			} catch {
				error = 'Penyimpanan notifikasi perangkat tidak tersedia.';
			}
		})();
	},
	async setSound(enabled: boolean) {
		try {
			await saveNotificationSound(enabled);
			soundEnabled = enabled;
			soundUnreadable = false;
			if (enabled) await unlockAudio();
			else audioController.stop();
			announce();
			await reconcile();
		} catch {
			error = 'Pilihan suara belum tersimpan. Penyimpanan perangkat tidak tersedia.';
		}
	},
	async testSound() {
		await unlockAudio();
		if (audioReady) audioController.chime();
		else error = 'Suara diblokir browser. Izinkan audio lalu coba lagi.';
	},
	async activatePush() {
		busy = true;
		error = '';
		try {
			if (!pushReady || !navigator.onLine)
				throw new Error('Push memerlukan browser yang mendukung, koneksi online, dan HTTPS.');
			if (!workerReady)
				throw new Error('Perbarui aplikasi lalu muat ulang agar service worker notifikasi siap.');
			await subscribeOrderPush(pushConfig, (permission) => {
				notificationPermission = permission;
			});
			pushActive = true;
			status = 'Push aktif. Suara latar belakang ditentukan sistem operasi.';
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Push belum dapat diaktifkan.';
		} finally {
			busy = false;
		}
	},
	async deactivatePush() {
		busy = true;
		try {
			await unsubscribeOrderPush();
			pushActive = false;
			status = 'Push nonaktif. Notifikasi dalam aplikasi tetap aktif.';
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Push belum dapat dinonaktifkan.';
		} finally {
			busy = false;
		}
	},
	start(): () => void {
		if (running) return () => {};
		running = true;
		clientId = crypto.randomUUID();
		disposedGeneration++;
		channel =
			typeof BroadcastChannel === 'undefined'
				? null
				: new BroadcastChannel('zatiaras-antrean-notifications');
		const changed = () => {
			void loadLocal()
				.then(acknowledgeVisible)
				.catch(() => {
					context = null;
					error = 'Penyimpanan notifikasi perangkat tidak tersedia.';
				});
		};
		if (channel) channel.onmessage = changed;
		const wake = () => {
			notificationPermission = currentNotificationPermission();
			void reconcile();
		};
		const visibility = () => {
			if (context)
				void updateNotificationQueueVisibility(context.context_id, clientId, visibleQueue()).catch(
					() => {
						context = null;
					}
				);
			wake();
		};
		const gesture = () => {
			if (!audioReady && getNotificationScope()) void unlockAudio();
		};
		const message = (event: MessageEvent) => {
			if (event.data?.type === 'ANTREAN_QUERY_VISIBILITY') {
				const matches = Boolean(
					context &&
					context.context_id === event.data.context_id &&
					notificationScopeMatches(context)
				);
				event.ports[0]?.postMessage({
					context_id: event.data.context_id,
					visible: Boolean(matches && document.visibilityState === 'visible'),
					queue_visible: Boolean(matches && visibleQueue())
				});
			} else if (event.data?.type === 'ANTREAN_PUSH') {
				changed();
				wake();
			}
		};
		const workerChanged = () => {
			void refreshPushReadiness().catch(() => {
				workerReady = false;
			});
		};
		window.addEventListener('online', wake);
		window.addEventListener('focus', wake);
		window.addEventListener('auth-session-refreshed', wake);
		window.addEventListener('storage', wake);
		window.addEventListener('pointerdown', gesture);
		window.addEventListener('keydown', gesture);
		document.addEventListener('visibilitychange', visibility);
		navigator.serviceWorker?.addEventListener('message', message);
		navigator.serviceWorker?.addEventListener('controllerchange', workerChanged);
		const unsub = realtimeManager.subscribe('buku_kas', wake);
		const tick = setInterval(() => {
			void (async () => {
				try {
					await loadLocal();
					if (context)
						await updateNotificationQueueVisibility(context.context_id, clientId, visibleQueue());
					await acknowledgeVisible();
					await ring();
				} catch {
					context = null;
					error = 'Penyimpanan notifikasi perangkat tidak tersedia.';
				}
			})();
		}, 5000);
		const generation = disposedGeneration;
		void refreshPushReadiness()
			.then((registration) => {
				if (pushReady && !registration?.active)
					return navigator.serviceWorker.ready.then(() => {
						if (running && generation === disposedGeneration) workerChanged();
					});
			})
			.catch(() => {
				if (!running || generation !== disposedGeneration) return;
				pushConfig = null;
				workerReady = false;
			});
		wake();
		return () => {
			running = false;
			disposedGeneration++;
			clearInterval(tick);
			unsub();
			channel?.close();
			channel = null;
			window.removeEventListener('online', wake);
			window.removeEventListener('focus', wake);
			window.removeEventListener('auth-session-refreshed', wake);
			window.removeEventListener('storage', wake);
			window.removeEventListener('pointerdown', gesture);
			window.removeEventListener('keydown', gesture);
			document.removeEventListener('visibilitychange', visibility);
			navigator.serviceWorker?.removeEventListener('message', message);
			navigator.serviceWorker?.removeEventListener('controllerchange', workerChanged);
			if (context)
				void updateNotificationQueueVisibility(context.context_id, clientId, false).catch(() => {
					/* Expiring heartbeat handles closed storage. */
				});
			audioController.close();
			pushActive = false;
			workerReady = false;
			context = null;
			validatedScope = null;
		};
	}
};
