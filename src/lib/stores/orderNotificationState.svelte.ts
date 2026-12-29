import { realtimeManager } from '$lib/realtime/realtimeManager';
import {
	claimNotificationAlarm,
	claimWebOrderChime,
	hasVisibleNotificationQueue,
	readNotificationContext,
	readNotificationSound,
	saveNotificationSound,
	updateNotificationQueueVisibility
} from '$lib/utils/orderNotificationLocal';
import {
	getNotificationScope,
	notificationScopeMatches
} from '$lib/services/orderNotificationService';
import {
	currentNotificationPermission,
	subscribeOrderPush,
	unsubscribeOrderPush
} from '$lib/stores/orderNotificationPush';
import {
	acknowledgeVisible,
	announce,
	audioController,
	loadLocal,
	runtime,
	visibleQueue
} from '$lib/stores/orderNotificationRuntime.svelte';
import { reconcile, refreshPushReadiness } from '$lib/stores/orderNotificationSync';

let busy = $state(false);

let ringBusy = false;
let lastRing = 0;

async function unlockAudio(): Promise<void> {
	const generation = runtime.disposedGeneration;
	await audioController.unlock(() => runtime.running && generation === runtime.disposedGeneration);
}

async function ring(): Promise<void> {
	if (
		ringBusy ||
		!runtime.audioReady ||
		!runtime.context ||
		!runtime.soundEnabled ||
		!runtime.context.events.length ||
		runtime.context.unacked_until <= Date.now() ||
		!notificationScopeMatches(runtime.context) ||
		hasVisibleNotificationQueue(runtime.context) ||
		Date.now() - lastRing < 4800
	)
		return;
	ringBusy = true;
	const captured = runtime.context;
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
		if (await claimNotificationAlarm(latest.context_id, runtime.clientId)) {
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
		const canPlay = () =>
			runtime.running && runtime.audioReady && runtime.soundEnabled !== false && active();
		if (!canPlay()) return;
		try {
			if (!(await readNotificationSound()) || !canPlay()) return;
			const claimed = await claimWebOrderChime(identity, ids);
			if (claimed && canPlay()) audioController.chime(true);
		} catch {
			// Visual alerts remain available when device storage is inaccessible.
			runtime.soundUnreadable = true;
		}
	},
	get context() {
		return runtime.context;
	},
	get unseenCount() {
		return runtime.context?.events.length ?? 0;
	},
	get soundEnabled() {
		return runtime.soundEnabled;
	},
	get soundUnreadable() {
		return runtime.soundUnreadable;
	},
	get audioReady() {
		return runtime.audioReady;
	},
	get pushActive() {
		return runtime.pushActive;
	},
	get pushReady() {
		return runtime.pushReady;
	},
	get workerReady() {
		return runtime.workerReady;
	},
	get pushConfigured() {
		return runtime.pushConfig?.push_configured ?? null;
	},
	get busy() {
		return busy;
	},
	get error() {
		return runtime.error;
	},
	get status() {
		return runtime.status;
	},
	get permission() {
		return runtime.notificationPermission;
	},
	setPage(path: string, accessible: boolean) {
		runtime.currentPath = path;
		runtime.queueAccessible = accessible;
		if (!runtime.running) return;
		void (async () => {
			try {
				if (runtime.context)
					await updateNotificationQueueVisibility(
						runtime.context.context_id,
						runtime.clientId,
						visibleQueue()
					);
				await acknowledgeVisible();
				await reconcile();
			} catch {
				runtime.error = 'Penyimpanan notifikasi perangkat tidak tersedia.';
			}
		})();
	},
	async setSound(enabled: boolean) {
		try {
			await saveNotificationSound(enabled);
			runtime.soundEnabled = enabled;
			runtime.soundUnreadable = false;
			if (enabled) await unlockAudio();
			else audioController.stop();
			announce();
			await reconcile();
		} catch {
			runtime.error = 'Pilihan suara belum tersimpan. Penyimpanan perangkat tidak tersedia.';
		}
	},
	async testSound() {
		await unlockAudio();
		if (runtime.audioReady) audioController.chime();
		else runtime.error = 'Suara diblokir browser. Izinkan audio lalu coba lagi.';
	},
	async activatePush() {
		busy = true;
		runtime.error = '';
		try {
			if (!runtime.pushReady || !navigator.onLine)
				throw new Error('Push memerlukan browser yang mendukung, koneksi online, dan HTTPS.');
			if (!runtime.workerReady)
				throw new Error('Perbarui aplikasi lalu muat ulang agar service worker notifikasi siap.');
			await subscribeOrderPush(runtime.pushConfig, (permission) => {
				runtime.notificationPermission = permission;
			});
			runtime.pushActive = true;
			runtime.status = 'Push aktif. Suara latar belakang ditentukan sistem operasi.';
		} catch (cause) {
			runtime.error = cause instanceof Error ? cause.message : 'Push belum dapat diaktifkan.';
		} finally {
			busy = false;
		}
	},
	async deactivatePush() {
		busy = true;
		try {
			await unsubscribeOrderPush();
			runtime.pushActive = false;
			runtime.status = 'Push nonaktif. Notifikasi dalam aplikasi tetap aktif.';
		} catch (cause) {
			runtime.error = cause instanceof Error ? cause.message : 'Push belum dapat dinonaktifkan.';
		} finally {
			busy = false;
		}
	},
	start(): () => void {
		if (runtime.running) return () => {};
		runtime.running = true;
		runtime.clientId = crypto.randomUUID();
		runtime.disposedGeneration++;
		runtime.channel =
			typeof BroadcastChannel === 'undefined'
				? null
				: new BroadcastChannel('zatiaras-antrean-notifications');
		const changed = () => {
			void loadLocal()
				.then(acknowledgeVisible)
				.catch(() => {
					runtime.context = null;
					runtime.error = 'Penyimpanan notifikasi perangkat tidak tersedia.';
				});
		};
		if (runtime.channel) runtime.channel.onmessage = changed;
		const wake = () => {
			runtime.notificationPermission = currentNotificationPermission();
			void reconcile();
		};
		const visibility = () => {
			if (runtime.context)
				void updateNotificationQueueVisibility(
					runtime.context.context_id,
					runtime.clientId,
					visibleQueue()
				).catch(() => {
					runtime.context = null;
				});
			wake();
		};
		const gesture = () => {
			if (!runtime.audioReady && getNotificationScope()) void unlockAudio();
		};
		const message = (event: MessageEvent) => {
			if (event.data?.type === 'ANTREAN_QUERY_VISIBILITY') {
				const matches = Boolean(
					runtime.context &&
					runtime.context.context_id === event.data.context_id &&
					notificationScopeMatches(runtime.context)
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
				runtime.workerReady = false;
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
					if (runtime.context)
						await updateNotificationQueueVisibility(
							runtime.context.context_id,
							runtime.clientId,
							visibleQueue()
						);
					await acknowledgeVisible();
					await ring();
				} catch {
					runtime.context = null;
					runtime.error = 'Penyimpanan notifikasi perangkat tidak tersedia.';
				}
			})();
		}, 5000);
		const generation = runtime.disposedGeneration;
		void refreshPushReadiness()
			.then((registration) => {
				if (runtime.pushReady && !registration?.active)
					return navigator.serviceWorker.ready.then(() => {
						if (runtime.running && generation === runtime.disposedGeneration) workerChanged();
					});
			})
			.catch(() => {
				if (!runtime.running || generation !== runtime.disposedGeneration) return;
				runtime.pushConfig = null;
				runtime.workerReady = false;
			});
		wake();
		return () => {
			runtime.running = false;
			runtime.disposedGeneration++;
			clearInterval(tick);
			unsub();
			runtime.channel?.close();
			runtime.channel = null;
			window.removeEventListener('online', wake);
			window.removeEventListener('focus', wake);
			window.removeEventListener('auth-session-refreshed', wake);
			window.removeEventListener('storage', wake);
			window.removeEventListener('pointerdown', gesture);
			window.removeEventListener('keydown', gesture);
			document.removeEventListener('visibilitychange', visibility);
			navigator.serviceWorker?.removeEventListener('message', message);
			navigator.serviceWorker?.removeEventListener('controllerchange', workerChanged);
			if (runtime.context)
				void updateNotificationQueueVisibility(
					runtime.context.context_id,
					runtime.clientId,
					false
				).catch(() => {
					/* Expiring heartbeat handles closed storage. */
				});
			audioController.close();
			runtime.pushActive = false;
			runtime.workerReady = false;
			runtime.context = null;
			runtime.validatedScope = null;
		};
	}
};
