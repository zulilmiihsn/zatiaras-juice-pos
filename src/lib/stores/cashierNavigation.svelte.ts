import { onMount } from 'svelte';
import { getOfflineSessionRevision, hasManagedCashierSession } from '$lib/auth/offlineSession';
import {
	KIOSK_SNAPSHOT_UPDATE,
	type KioskSnapshotUpdate
} from '$lib/services/kioskOfflineReadiness';
import { clearUserRole } from './userRole.svelte';

export function createCashierNavigation() {
	let available = $state(false);
	onMount(() => {
		let revision: string | null = null;
		let invalid = false;
		function sync() {
			try {
				available = !invalid && hasManagedCashierSession();
			} catch {
				available = false;
			}
		}
		function sessionChanged(event?: Event) {
			try {
				const next = getOfflineSessionRevision();
				if (event?.type === 'storage') {
					// A different tab cannot transfer its authenticated role to this page.
					if (next !== revision) {
						clearUserRole();
						invalid = true;
					}
				} else {
					invalid = false;
				}
				revision = next;
				sync();
			} catch {
				invalid = true;
				available = false;
			}
		}
		function snapshotChanged(event: Event) {
			const update = (event as CustomEvent<KioskSnapshotUpdate>).detail;
			if (update?.state === 'invalid') invalid = true;
			else if (update?.state === 'live') invalid = false;
			sync();
		}
		sessionChanged();
		window.addEventListener('storage', sessionChanged);
		window.addEventListener('auth-session-refreshed', sessionChanged);
		window.addEventListener(KIOSK_SNAPSHOT_UPDATE, snapshotChanged);
		return () => {
			window.removeEventListener('storage', sessionChanged);
			window.removeEventListener('auth-session-refreshed', sessionChanged);
			window.removeEventListener(KIOSK_SNAPSHOT_UPDATE, snapshotChanged);
		};
	});
	return {
		get available() {
			return available;
		}
	};
}
