import { readOfflineSessionSnapshot } from '$lib/auth/offlineSession';
import { readOfflineSummaryScope, type OfflineSummaryScope } from './offlineSummary';

type Kind = 'catat' | 'struk';

interface SavedRecords<T> {
	scope: OfflineSummaryScope;
	grantEpoch: string | null;
	savedAt: number;
	expiresAt: number;
	rows: T[];
}

const recordKey = (kind: Kind) => `zatiaras_offline_records_v1:${kind}`;
const epochKey = (kind: Kind) => `${recordKey(kind)}:epoch`;

function readGrantEpoch(kind: Kind) {
	try {
		return localStorage.getItem(epochKey(kind));
	} catch {
		return undefined;
	}
}

const sameScope = (a: OfflineSummaryScope, b: OfflineSummaryScope) =>
	a?.revision === b.revision && a.userId === b.userId && a.branch === b.branch && a.role === b.role;

export function readRecordsScope() {
	const scope = readOfflineSummaryScope();
	return scope?.role === 'kasir' || scope?.role === 'pemilik' ? scope : null;
}

export function readOfflineRecords<T>(kind: Kind, now = Date.now()): SavedRecords<T> | null {
	const scope = readRecordsScope();
	if (!scope) return null;
	try {
		const saved = JSON.parse(
			localStorage.getItem(recordKey(kind)) ?? 'null'
		) as SavedRecords<T> | null;
		return saved &&
			sameScope(saved.scope, scope) &&
			saved.grantEpoch !== undefined &&
			saved.grantEpoch === readGrantEpoch(kind) &&
			Number.isSafeInteger(saved.savedAt) &&
			saved.savedAt <= now &&
			Number.isSafeInteger(saved.expiresAt) &&
			saved.expiresAt > now &&
			Array.isArray(saved.rows)
			? saved
			: null;
	} catch {
		return null;
	}
}

export function canUseOfflineCatat() {
	return readOfflineRecords('catat') !== null;
}

/** Cache only data from an identified and explicitly authorized live response. */
export function captureOfflineRecords<T>(kind: Kind, scope = readRecordsScope()) {
	const requestedAt = Date.now();
	const grantEpoch = readGrantEpoch(kind);
	let granted = false;
	return {
		observe(response: Response) {
			const active = readRecordsScope();
			if (
				!scope ||
				!active ||
				!sameScope(active, scope) ||
				grantEpoch === undefined ||
				readGrantEpoch(kind) !== grantEpoch
			)
				return;
			granted =
				response.ok &&
				response.headers.get('X-Zpos-Offline-User') === encodeURIComponent(scope.userId);
			if (!granted && (response.ok || response.status === 401 || response.status === 403)) {
				removeRecords(kind);
			}
		},
		store(rows: T[]) {
			const active = readRecordsScope();
			const session = readOfflineSessionSnapshot();
			if (
				!granted ||
				!scope ||
				!active ||
				!sameScope(active, scope) ||
				!session ||
				grantEpoch === undefined ||
				readGrantEpoch(kind) !== grantEpoch
			)
				return;
			if ((readOfflineRecords<T>(kind)?.savedAt ?? 0) > requestedAt) return;
			const expiresAt = Math.min(session.expiresAt, requestedAt + 30 * 60_000);
			try {
				const json = JSON.stringify({
					scope,
					savedAt: requestedAt,
					grantEpoch,
					expiresAt,
					rows
				} satisfies SavedRecords<T>);
				if (json.length <= 512_000) localStorage.setItem(recordKey(kind), json);
			} catch {
				// Local capacity never changes the result of a successful online read.
			}
		}
	};
}

function removeRecords(kind: Kind) {
	try {
		localStorage.removeItem(recordKey(kind));
		// Even if a request from another tab writes afterward, its old grant is no longer readable.
		localStorage.setItem(epochKey(kind), crypto.randomUUID());
	} catch {
		// The session revision still fences the old data.
	}
}

export function clearOfflineRecords() {
	removeRecords('catat');
	removeRecords('struk');
}
