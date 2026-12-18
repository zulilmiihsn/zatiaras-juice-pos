import { getOfflineSessionRevision } from '$lib/auth/offlineSession';
import {
	KIOSK_SNAPSHOT_UPDATE,
	type KioskSnapshotUpdate
} from '$lib/services/kioskOfflineReadiness';
import type { KioskPosSession } from '$lib/services/kioskPosSession';
import { productionEvents } from '$lib/services/productionClient';

export function watchKioskQueueSession(
	initial: KioskPosSession,
	onInvalid: () => void,
	onVisible: () => void
) {
	const revision = getOfflineSessionRevision();
	let session: KioskPosSession | null = initial;
	let timer: number | undefined;

	function current() {
		return session &&
			revision &&
			revision === getOfflineSessionRevision() &&
			session.branch === localStorage.getItem('selectedBranch') &&
			session.expiresAt > Date.now()
			? session
			: null;
	}

	function invalidate() {
		session = null;
		window.clearTimeout(timer);
		onInvalid();
	}

	function scheduleExpiry(expiresAt: number) {
		window.clearTimeout(timer);
		timer = window.setTimeout(invalidate, Math.max(0, expiresAt - Date.now()));
	}

	const snapshotUpdated = (event: Event) => {
		const update = (event as CustomEvent<KioskSnapshotUpdate>).detail;
		if (update.state === 'unavailable') return;
		if (
			update.state === 'live' &&
			update.session.branch === session?.branch &&
			update.session.userId === session.userId &&
			revision === getOfflineSessionRevision()
		) {
			session = update.session;
			scheduleExpiry(session.expiresAt);
		} else invalidate();
	};
	const onStorage = () => {
		if (!current()) invalidate();
	};
	// Kiosk-only sessions do not have a web socket. Recheck on return without polling.
	const visibilityChanged = () => {
		if (document.visibilityState === 'visible') onVisible();
	};
	scheduleExpiry(initial.expiresAt);
	window.addEventListener(KIOSK_SNAPSHOT_UPDATE, snapshotUpdated);
	window.addEventListener('storage', onStorage);
	document.addEventListener('visibilitychange', visibilityChanged);
	return {
		current,
		invalidate,
		dispose() {
			session = null;
			window.clearTimeout(timer);
			window.removeEventListener(KIOSK_SNAPSHOT_UPDATE, snapshotUpdated);
			window.removeEventListener('storage', onStorage);
			document.removeEventListener('visibilitychange', visibilityChanged);
		}
	};
}

export function watchQueueEvents(
	reload: () => void,
	recover: () => void,
	onConnectionChange: (online: boolean) => void,
	onSyncMessage: (event: Event) => void
) {
	const listeners: Array<[string, EventListener]> = [
		...productionEvents.map((event): [string, EventListener] => [event, reload]),
		['online', () => onConnectionChange(true)],
		['offline', () => onConnectionChange(false)],
		[
			'pending-synced',
			() => {
				reload();
				recover();
			}
		],
		['auth-session-refreshed', recover],
		['antrean-synced', reload],
		['antrean-conflict', reload],
		['antrean-sync-message', onSyncMessage],
		[
			'focus',
			() => {
				if (navigator.onLine) recover();
			}
		]
	];
	for (const [event, handler] of listeners) window.addEventListener(event, handler);
	return () => {
		for (const [event, handler] of listeners) window.removeEventListener(event, handler);
	};
}
