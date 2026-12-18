import {
	getOfflineSessionRevision,
	hasManagedCashierSession,
	markManagedCashierSession,
	readOfflineSessionSnapshot
} from '$lib/auth/offlineSession';
import {
	clearKioskOfflineSession,
	rememberKioskOfflineSession
} from '$lib/auth/kioskOfflineSession';
import { isStaffRole } from '$lib/utils/roles';
import {
	fetchKioskPos,
	isKioskTransportError,
	KioskSessionExpired,
	type KioskPosSession
} from './kioskPosSession';
import { probeKioskOutbox, syncKioskSales } from './kioskSaleOutbox';
import { syncProductionIntents } from './orderQueueSync';

export const KIOSK_SNAPSHOT_UPDATE = 'kiosk-snapshot-update';

export type KioskSnapshotUpdate =
	{ state: 'live'; session: KioskPosSession } | { state: 'unavailable' } | { state: 'invalid' };

function notifySnapshot(detail: KioskSnapshotUpdate) {
	window.dispatchEvent(new CustomEvent(KIOSK_SNAPSHOT_UPDATE, { detail }));
}

export async function verifyKioskOfflineShell(): Promise<boolean> {
	try {
		const worker = (await navigator.serviceWorker?.getRegistration('/pos'))?.active;
		if (!worker || worker.state !== 'activated') return false;
		return await new Promise<boolean>((resolve) => {
			const channel = new MessageChannel();
			const finish = (value: boolean) => {
				clearTimeout(timeout);
				channel.port1.close();
				channel.port2.close();
				resolve(value);
			};
			const timeout = setTimeout(() => finish(false), 2_000);
			channel.port1.onmessage = (event: MessageEvent<unknown>) => finish(event.data === true);
			try {
				worker.postMessage({ type: 'POS_OFFLINE_SHELL' }, [channel.port2]);
			} catch {
				finish(false);
			}
		});
	} catch {
		return false;
	}
}

function identity() {
	try {
		return JSON.stringify([getOfflineSessionRevision(), localStorage.getItem('selectedBranch')]);
	} catch {
		return null;
	}
}

function matchesBrowser(session: KioskPosSession) {
	if (session.branch !== localStorage.getItem('selectedBranch')) return false;
	if (!session.pairedWebSession) return true;
	const user = readOfflineSessionSnapshot()?.user;
	return user?.id === session.userId && user.branch === session.branch && isStaffRole(user.role);
}

let generation = 0;
let latest: { identity: string | null; at: number; session: KioskPosSession } | undefined;
let inFlight: { identity: string | null; request: Promise<KioskPosSession | null> } | undefined;
let storageProbe: Promise<boolean> | undefined;

export function prepareKioskStorage() {
	return (storageProbe ??= (async () =>
		Boolean(navigator.locks) &&
		(await verifyKioskOfflineShell()) &&
		(await probeKioskOutbox()))().finally(() => {
		storageProbe = undefined;
	}));
}

/** Share the authenticated read between background preparation and opening POS. */
export function refreshKioskSnapshot(): Promise<KioskPosSession | null> {
	const key = identity();
	if (inFlight?.identity === key) return inFlight.request;
	const revision = generation;
	const sameContext = () => identity() === key && generation === revision;
	const request = (async () => {
		try {
			const live = await fetchKioskPos();
			if (!sameContext()) return null;
			if (live && key) {
				if (!matchesBrowser(live)) throw new KioskSessionExpired();
				markManagedCashierSession();
				rememberKioskOfflineSession(live);
				latest = { identity: key, at: Date.now(), session: live };
				notifySnapshot({ state: 'live', session: live });
			} else if (key) {
				latest = undefined;
				clearKioskOfflineSession();
				notifySnapshot({ state: 'invalid' });
			}
			return live;
		} catch (error) {
			if (sameContext() && key) {
				latest = undefined;
				if (isKioskTransportError(error)) {
					notifySnapshot({ state: 'unavailable' });
				} else {
					clearKioskOfflineSession();
					notifySnapshot({ state: 'invalid' });
				}
			}
			throw error;
		}
	})().finally(() => {
		if (inFlight?.request === request) inFlight = undefined;
	});
	inFlight = { identity: key, request };
	return request;
}

export function notifyKioskShiftChanged() {
	if (typeof window === 'undefined') return;
	generation++;
	inFlight = undefined;
	latest = undefined;
	clearKioskOfflineSession();
	window.dispatchEvent(new Event('kiosk-shift-changed'));
}

/** Foreground only; a suspended browser may not run timers or network events. */
export function startKioskContinuity() {
	let stopped = false;
	let running = false;
	let refreshRequested = false;
	async function run() {
		if (running || stopped || !navigator.onLine) return;
		running = true;
		const refresh = refreshRequested;
		refreshRequested = false;
		const start = identity();
		const revision = generation;
		const current = () => !stopped && start === identity() && generation === revision;
		try {
			if (!start || !hasManagedCashierSession()) return;
			if (refresh || latest?.identity !== start || Date.now() - latest.at >= 60_000) {
				await refreshKioskSnapshot();
				if (current()) void prepareKioskStorage();
			}
			const active = latest;
			if (active?.identity !== start) return;
			const stillCurrent = () =>
				current() && active.session.expiresAt > Date.now() && matchesBrowser(active.session);
			if (!stillCurrent()) return;
			await syncKioskSales(active.session, stillCurrent);
			if (stillCurrent()) await syncProductionIntents(active.session, stillCurrent);
		} catch {
			// Leave the local queue untouched on session, network or storage failure.
		} finally {
			running = false;
			window.dispatchEvent(new Event('kiosk-outbox-observed'));
			if (refreshRequested) void run();
		}
	}
	const refresh = () => {
		refreshRequested = true;
		void run();
	};
	const sync = () => void run();
	const onVisible = () => {
		if (document.visibilityState === 'visible') refresh();
	};
	const events = ['auth-session-refreshed', 'kiosk-shift-changed', 'online'];
	for (const event of events) window.addEventListener(event, refresh);
	window.addEventListener('kiosk-outbox-changed', sync);
	document.addEventListener('visibilitychange', onVisible);
	const timer = setInterval(sync, 15_000);
	refresh();
	return () => {
		stopped = true;
		clearInterval(timer);
		for (const event of events) window.removeEventListener(event, refresh);
		window.removeEventListener('kiosk-outbox-changed', sync);
		document.removeEventListener('visibilitychange', onVisible);
	};
}
