import {
	getOfflineSessionRevision,
	hasManagedCashierSession,
	readOfflineSessionSnapshot
} from './offlineSession';
import { isKasirRole, isPemilikRole } from '$lib/utils/roles';
import type { KioskPosSession } from '$lib/services/kioskPosSession';

const KEY = 'zatiaras_pos_snapshot_v1';
const branchIds = new Set(['samarinda', 'balikpapan', 'berau']);
const object = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const amount = (value: unknown): value is number =>
	typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

interface Storage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

function isUsable(value: unknown, now: number): value is KioskPosSession {
	if (
		!object(value) ||
		value.scope !== 'operasional' ||
		typeof value.branch !== 'string' ||
		!branchIds.has(value.branch) ||
		!text(value.userId) ||
		!text(value.username) ||
		!amount(value.expiresAt) ||
		value.expiresAt <= now ||
		!amount(value.catalogExpiresAt) ||
		value.catalogExpiresAt <= now ||
		!object(value.shiftStatus) ||
		!Array.isArray(value.products) ||
		value.products.length === 0
	)
		return false;
	const shift = value.shiftStatus;
	if (
		shift.state !== 'closed' &&
		(shift.state !== 'open' || !text(shift.id) || !amount(shift.openingCash))
	)
		return false;
	return value.products.every(
		(row: unknown) =>
			object(row) &&
			text(row.id) &&
			text(row.nama) &&
			amount(row.harga) &&
			row.harga > 0 &&
			(row.hargaJumbo === null || amount(row.hargaJumbo)) &&
			(row.category === null ||
				(object(row.category) &&
					(text(row.category.id) || amount(row.category.id)) &&
					text(row.category.nama))) &&
			Array.isArray(row.addOns) &&
			row.addOns.every(
				(extra: unknown) =>
					object(extra) && text(extra.id) && text(extra.nama) && amount(extra.harga)
			)
	);
}

/** This is UI/queue readiness only; the coordinator still owns checkout and revocation. */
export function readKioskOfflineSession(storage: Storage = localStorage, now = Date.now()) {
	try {
		if (!hasManagedCashierSession(storage)) return null;
		const value: unknown = JSON.parse(storage.getItem(KEY) ?? 'null');
		if (
			!object(value) ||
			value.revision !== getOfflineSessionRevision(storage) ||
			!isUsable(value.session, now)
		)
			return null;
		if (storage.getItem('selectedBranch') !== value.session.branch) return null;
		if (value.session.pairedWebSession) {
			const web = readOfflineSessionSnapshot(storage, now)?.user;
			if (
				web?.id !== value.session.userId ||
				web.branch !== value.session.branch ||
				(!isKasirRole(web.role) && !isPemilikRole(web.role))
			)
				return null;
		}
		return value.session;
	} catch {
		return null;
	}
}

export function rememberKioskOfflineSession(
	session: KioskPosSession,
	storage: Storage = localStorage,
	now = Date.now()
) {
	try {
		const revision = getOfflineSessionRevision(storage);
		if (!revision || !isUsable(session, now)) {
			storage.removeItem(KEY);
			return;
		}
		storage.setItem(KEY, JSON.stringify({ revision, session }));
	} catch {
		// The online POS remains usable when private storage is restricted.
	}
}

export function clearKioskOfflineSession(storage: Storage = localStorage) {
	try {
		storage.removeItem(KEY);
	} catch {
		// The login/session revision also invalidates an inaccessible snapshot.
	}
}
