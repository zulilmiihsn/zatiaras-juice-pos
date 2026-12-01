import type { KioskCashierSession } from '$lib/types/kioskCashier';
import { clearOfflineSessionSnapshot, getOfflineSessionRevision } from './offlineSession';

const STORAGE_KEY = 'zatiaras_kasir_snapshot_v1';
const BRANCHES = new Set(['samarinda', 'balikpapan', 'berau']);
const CLOSED_STATES = new Set(['closed', 'policy-blocked', 'uninitialized', 'unknown']);
const record = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);
const hasText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const money = (value: unknown): value is number =>
	typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function isCashierSession(value: unknown): value is KioskCashierSession {
	if (
		!record(value) ||
		value.scope !== 'operasional' ||
		typeof value.branch !== 'string' ||
		!BRANCHES.has(value.branch) ||
		!hasText(value.userId) ||
		!hasText(value.username) ||
		!money(value.expiresAt) ||
		(value.catalogExpiresAt !== null && !money(value.catalogExpiresAt)) ||
		typeof value.pinRequired !== 'boolean' ||
		!record(value.shiftStatus) ||
		!Array.isArray(value.products)
	)
		return false;
	const shift = value.shiftStatus;
	if (shift.state === 'open') {
		if (
			typeof shift.id !== 'string' ||
			!/^[-\w]{1,128}$/.test(shift.id) ||
			!money(shift.openingCash)
		)
			return false;
	} else if (typeof shift.state !== 'string' || !CLOSED_STATES.has(shift.state)) return false;
	return value.products.every(
		(item: unknown) =>
			record(item) &&
			hasText(item.id) &&
			hasText(item.nama) &&
			money(item.harga) &&
			item.harga > 0 &&
			(item.hargaJumbo === null || (money(item.hargaJumbo) && item.hargaJumbo > 0)) &&
			Array.isArray(item.addOns) &&
			item.addOns.every(
				(extra: unknown) =>
					record(extra) && hasText(extra.id) && hasText(extra.nama) && money(extra.harga)
			)
	);
}

export function rememberKioskPosSession(session: KioskCashierSession): void {
	try {
		localStorage.setItem(
			STORAGE_KEY,
			JSON.stringify({ revision: getOfflineSessionRevision(), session })
		);
	} catch {
		// A storage-restricted browser can use the live session but cannot start offline.
	}
}

export function hasStoredKioskPosSession(session: KioskCashierSession): boolean {
	try {
		const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
		return (
			record(value) &&
			value.revision === getOfflineSessionRevision() &&
			JSON.stringify(value.session) === JSON.stringify(session)
		);
	} catch {
		return false;
	}
}

export function hasUsableKioskCatalog(session: KioskCashierSession, now = Date.now()): boolean {
	return Boolean(
		session.catalogExpiresAt && session.catalogExpiresAt > now && session.products.length
	);
}

export function clearKioskPosSession(): void {
	try {
		localStorage.removeItem(STORAGE_KEY);
	} catch {
		// The session revision and server logout still invalidate access.
	}
}

export type KioskPosResult =
	| { kind: 'legacy' }
	| { kind: 'unavailable' }
	| { kind: 'kiosk'; session: KioskCashierSession; offline: boolean };

export async function loadKioskPosSession(): Promise<KioskPosResult> {
	let snapshot: KioskCashierSession | null = null;
	let revision: string | null;
	try {
		const stored = localStorage.getItem(STORAGE_KEY);
		if (!stored) return { kind: 'legacy' };
		revision = getOfflineSessionRevision();
		const value: unknown = JSON.parse(stored);
		if (!record(value) || value.revision !== revision || !isCashierSession(value.session))
			return { kind: 'unavailable' };
		snapshot = value.session;
	} catch {
		return { kind: 'unavailable' };
	}
	if (navigator.onLine) {
		try {
			const response = await fetch('/api/pos/kiosk', {
				cache: 'no-store',
				signal: AbortSignal.timeout(5000)
			});
			if (getOfflineSessionRevision() !== revision) return { kind: 'unavailable' };
			if (response.status === 401 || response.status === 403) {
				clearKioskPosSession();
				clearOfflineSessionSnapshot();
				return { kind: 'unavailable' };
			}
			if (!response.ok && response.status < 500) return { kind: 'unavailable' };
			if (response.ok) {
				const session: unknown = await response.json();
				if (getOfflineSessionRevision() !== revision || !isCashierSession(session))
					return { kind: 'unavailable' };
				const cachedCatalog =
					!hasUsableKioskCatalog(session) &&
					hasUsableKioskCatalog(snapshot) &&
					snapshot.branch === session.branch &&
					snapshot.userId === session.userId;
				const next = cachedCatalog
					? {
							...session,
							products: snapshot.products,
							catalogExpiresAt: snapshot.catalogExpiresAt
						}
					: session;
				rememberKioskPosSession(next);
				return { kind: 'kiosk', session: next, offline: false };
			}
		} catch {
			// A network failure can use the already verified snapshot, never extend its expiry.
		}
	}
	const now = Date.now();
	if (
		getOfflineSessionRevision() !== revision ||
		snapshot.expiresAt <= now ||
		!hasUsableKioskCatalog(snapshot, now) ||
		(snapshot.shiftStatus.state !== 'open' && snapshot.shiftStatus.state !== 'closed')
	)
		return { kind: 'unavailable' };
	return { kind: 'kiosk', session: snapshot, offline: true };
}
