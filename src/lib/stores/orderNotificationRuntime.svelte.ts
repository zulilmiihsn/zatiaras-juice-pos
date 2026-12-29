import {
	acknowledgeNotificationSeen,
	clearNotificationContext,
	readNotificationContext,
	readNotificationSound,
	updateNotificationQueueVisibility
} from '$lib/utils/orderNotificationLocal';
import type { ActiveOrderNotificationContext } from '$lib/utils/orderNotificationLocal';
import {
	getNotificationScope,
	notificationScopeMatches,
	sendNotificationAcknowledgement
} from '$lib/services/orderNotificationService';
import type { NotificationScope } from '$lib/services/orderNotificationService';
import type { OrderNotificationConfig } from '$lib/types/orderNotifications';
import { createOrderNotificationAudio } from '$lib/stores/orderNotificationAudio';

/** State bersama notifikasi Antrean; hanya untuk modul orderNotification*. */
class OrderNotificationRuntime {
	context = $state<ActiveOrderNotificationContext | null>(null);
	// null = preferensi perangkat belum terbaca; UI tidak boleh menebak default.
	soundEnabled = $state<boolean | null>(null);
	// Baris preferensi rusak/IDB gagal: switch tetap bisa dipakai untuk menimpa.
	soundUnreadable = $state(false);
	audioReady = $state(false);
	pushActive = $state(false);
	pushReady = $state(false);
	workerReady = $state(false);
	pushConfig = $state<OrderNotificationConfig | null>(null);
	notificationPermission = $state<NotificationPermission | 'unsupported'>('unsupported');
	error = $state('');
	status = $state('Memeriksa kesiapan perangkat…');

	channel: BroadcastChannel | null = null;
	running = false;
	validatedScope: NotificationScope | null = null;
	disposedGeneration = 0;
	clientId = '';
	currentPath = '';
	queueAccessible = false;
	lastAckSeen = -1;
	lastAckDelivered = -1;
}

export const runtime = new OrderNotificationRuntime();

export const audioController = createOrderNotificationAudio((ready) => {
	runtime.audioReady = ready;
});

export function visibleQueue(): boolean {
	return (
		runtime.queueAccessible &&
		/^\/antrean(?:\/|$)/.test(runtime.currentPath) &&
		document.visibilityState === 'visible'
	);
}

export function announce() {
	runtime.channel?.postMessage({ type: 'changed' });
}

export async function loadLocal(): Promise<void> {
	try {
		runtime.soundEnabled = await readNotificationSound();
		runtime.soundUnreadable = false;
	} catch {
		runtime.soundEnabled = null;
		runtime.soundUnreadable = true;
	}
	const local = await readNotificationContext();
	const scope = getNotificationScope();
	if (local && !notificationScopeMatches(local, scope)) {
		await clearNotificationContext(local.context_id);
		navigator.serviceWorker?.controller?.postMessage({
			type: 'ANTREAN_CONTEXT_CLEAR',
			context_id: local.context_id
		});
		runtime.context = null;
		runtime.pushActive = false;
		audioController.stop();
		announce();
		return;
	}
	if (
		!runtime.validatedScope ||
		!scope ||
		runtime.validatedScope.expires_at <= Date.now() ||
		runtime.validatedScope.branch !== scope.branch ||
		runtime.validatedScope.user_id !== scope.user_id
	) {
		runtime.context = null;
		runtime.pushActive = false;
		audioController.stop();
		return;
	}
	if (runtime.context?.context_id !== local?.context_id) {
		runtime.lastAckSeen = -1;
		runtime.lastAckDelivered = -1;
	}
	runtime.context = local;
	if (!local) runtime.pushActive = false;
	if (!runtime.soundEnabled) audioController.stop();
	else if (!runtime.context?.events.length) audioController.stop(false);
}

export async function acknowledgeVisible(): Promise<void> {
	if (!runtime.context || !visibleQueue() || !notificationScopeMatches(runtime.context)) return;
	audioController.stop(false);
	const captured = runtime.context;
	const generation = runtime.disposedGeneration;
	let cursor = captured.read_cursor;
	for (const event of captured.events) cursor = Math.max(cursor, event.sequence);
	await updateNotificationQueueVisibility(captured.context_id, runtime.clientId, true);
	runtime.context = await acknowledgeNotificationSeen(captured.context_id, cursor);
	navigator.serviceWorker?.controller?.postMessage({
		type: 'ANTREAN_CLOSE_NOTIFICATIONS',
		context_id: captured.context_id,
		cursor
	});
	if (cursor > captured.seen_cursor || captured.events.length) {
		announce();
		if (runtime.context && navigator.onLine) {
			try {
				await sendNotificationAcknowledgement(captured, cursor, 'seen');
				if (
					generation === runtime.disposedGeneration &&
					runtime.context?.context_id === captured.context_id
				)
					runtime.lastAckSeen = Math.max(runtime.lastAckSeen, cursor);
			} catch {
				if (generation === runtime.disposedGeneration)
					runtime.error =
						'Antrean telah dibuka di perangkat ini; konfirmasi server menunggu koneksi.';
			}
		}
	}
}
