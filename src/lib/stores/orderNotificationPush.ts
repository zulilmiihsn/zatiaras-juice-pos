import {
	getNotificationScope,
	getOrderNotificationConfig,
	notificationRegistration,
	registerNotificationDevice
} from '$lib/services/orderNotificationService';
import type { OrderNotificationConfig, OrderPushSubscription } from '$lib/types/orderNotifications';

export function supportsNotificationWorker(worker: ServiceWorker | null): Promise<boolean> {
	if (!worker) return Promise.resolve(false);
	// iOS 16.4 supports Web Push but lacks withResolvers; its native Promise API needs an executor.
	return new Promise((resolve) => {
		const channel = new MessageChannel();
		const finish = (supported: boolean) => {
			clearTimeout(timeout);
			channel.port1.close();
			channel.port2.close();
			resolve(supported);
		};
		const timeout = setTimeout(() => finish(false), 1500);
		channel.port1.onmessage = (event: MessageEvent<unknown>) => {
			const value = event.data;
			finish(
				typeof value === 'object' &&
					value !== null &&
					'type' in value &&
					value.type === 'ANTREAN_CAPABILITIES' &&
					'version' in value &&
					value.version === 1
			);
		};
		try {
			worker.postMessage({ type: 'ANTREAN_CAPABILITIES' }, [channel.port2]);
		} catch {
			finish(false);
		}
	});
}

export function isPushSupportedEnvironment(): boolean {
	return Boolean(
		window.isSecureContext &&
		'serviceWorker' in navigator &&
		'PushManager' in window &&
		'Notification' in window
	);
}

export function currentNotificationPermission(): NotificationPermission | 'unsupported' {
	return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

export async function inspectPushReadiness(): Promise<{
	pushReady: boolean;
	permission: NotificationPermission | 'unsupported';
	pushConfig: OrderNotificationConfig | null;
	registration: ServiceWorkerRegistration | undefined;
	workerReady: boolean;
	subscribed: boolean;
}> {
	const pushReady = isPushSupportedEnvironment();
	const permission = currentNotificationPermission();
	if (!pushReady) {
		return {
			pushReady: false,
			permission,
			pushConfig: null,
			registration: undefined,
			workerReady: false,
			subscribed: false
		};
	}
	const pushConfig =
		navigator.onLine && getNotificationScope() ? await getOrderNotificationConfig() : null;
	const registration = await navigator.serviceWorker.getRegistration();
	const workerReady = await supportsNotificationWorker(registration?.active ?? null);
	const subscribed = Boolean(registration && (await registration.pushManager.getSubscription()));
	return {
		pushReady,
		permission,
		pushConfig,
		registration,
		workerReady,
		subscribed
	};
}

export async function subscribeOrderPush(
	config: OrderNotificationConfig | null,
	onPermission: (permission: NotificationPermission | 'unsupported') => void
): Promise<void> {
	if (!config?.push_configured || !config.vapid_public_key) {
		throw new Error(
			'Push belum dikonfigurasi oleh pengelola server. Muat ulang saat online untuk memeriksa kesiapan.'
		);
	}
	const permission = await Notification.requestPermission();
	onPermission(permission);
	if (permission !== 'granted') {
		throw new Error(
			permission === 'denied'
				? 'Izin notifikasi ditolak. Ubah izin di pengaturan browser.'
				: 'Izin notifikasi belum diberikan.'
		);
	}
	const registration = await navigator.serviceWorker.getRegistration();
	if (!registration?.active || !(await supportsNotificationWorker(registration.active))) {
		throw new Error('Perbarui aplikasi lalu muat ulang agar service worker notifikasi siap.');
	}
	const key = config.vapid_public_key.replace(/-/g, '+').replace(/_/g, '/');
	const applicationServerKey = Uint8Array.from(
		atob(key.padEnd(Math.ceil(key.length / 4) * 4, '=')),
		(char) => char.charCodeAt(0)
	);
	let subscription = await registration.pushManager.getSubscription();
	// An IndexedDB reset can retain the native subscription but lose its ownership token.
	if (subscription && !notificationRegistration.push_active) {
		if (!(await subscription.unsubscribe())) {
			throw new Error('Langganan lama belum dapat dilepas. Coba aktifkan push kembali.');
		}
		subscription = null;
	}
	subscription ??= await registration.pushManager.subscribe({
		userVisibleOnly: true,
		applicationServerKey
	});
	const registered = await registerNotificationDevice(
		subscription.toJSON() as OrderPushSubscription
	);
	if (!registered || !notificationRegistration.push_active) {
		throw new Error('Push browser tersedia tetapi belum terdaftar untuk sesi ini.');
	}
}

export async function unsubscribeOrderPush(): Promise<void> {
	if (!navigator.onLine) {
		throw new Error('Online diperlukan untuk menonaktifkan push di server.');
	}
	await registerNotificationDevice(null);
	const registration = await navigator.serviceWorker.getRegistration();
	await (await registration?.pushManager.getSubscription())?.unsubscribe();
}
