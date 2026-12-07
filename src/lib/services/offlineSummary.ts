import { getOfflineSessionRevision, readOfflineSessionSnapshot } from '$lib/auth/offlineSession';
import { isKasirRole } from '$lib/utils/roles';
import { formatDateYmdWita } from '$lib/utils/dateTime';
import { roundMoney } from '$lib/utils/money';
import type { KioskPendingSale } from './kioskSaleOutbox';

export type OfflineSummaryPage = 'beranda' | 'laporan';

export interface OfflineSummaryScope {
	branch: string;
	userId: string;
	role: 'kasir' | 'pemilik' | 'admin';
	revision: string;
}

export interface OfflineSummaryData {
	startDate: string;
	endDate: string;
	income: number;
	expenses?: number;
	transactions?: number;
}

interface OfflineSummary extends OfflineSummaryData {
	scope: OfflineSummaryScope;
	savedAt: number;
	expiresAt: number;
}

const key = (page: OfflineSummaryPage) => `zatiaras_offline_summary_v1:${page}`;
const sameScope = (a: OfflineSummaryScope, b: OfflineSummaryScope) =>
	a?.revision === b.revision && a.branch === b.branch && a.userId === b.userId && a.role === b.role;
const date = (value: unknown): value is string =>
	typeof value === 'string' &&
	/^\d{4}-\d{2}-\d{2}$/.test(value) &&
	Number.isFinite(Date.parse(`${value}T00:00:00Z`));
const money = (n: unknown): n is number =>
	typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER / 100;

export function readOfflineSummaryScope(): OfflineSummaryScope | null {
	try {
		const session = readOfflineSessionSnapshot();
		const revision = getOfflineSessionRevision();
		const { id, branch, role } = session?.user ?? {};
		if (
			!revision ||
			typeof id !== 'string' ||
			typeof branch !== 'string' ||
			branch !== localStorage.getItem('selectedBranch') ||
			(role !== 'kasir' && role !== 'pemilik' && role !== 'admin')
		)
			return null;
		return { revision, branch, userId: id, role };
	} catch {
		return null;
	}
}

function validData(data: OfflineSummaryData) {
	return (
		date(data.startDate) &&
		date(data.endDate) &&
		data.startDate <= data.endDate &&
		money(data.income) &&
		(data.expenses === undefined || money(data.expenses)) &&
		(data.transactions === undefined ||
			(Number.isSafeInteger(data.transactions) && data.transactions >= 0))
	);
}

export function readOfflineSummary(
	page: OfflineSummaryPage,
	scope: OfflineSummaryScope,
	now = Date.now()
) {
	try {
		const data = JSON.parse(localStorage.getItem(key(page)) ?? 'null') as OfflineSummary | null;
		return data &&
			sameScope(data.scope, scope) &&
			validData(data) &&
			Number.isSafeInteger(data.savedAt) &&
			data.savedAt <= now &&
			Number.isSafeInteger(data.expiresAt) &&
			data.expiresAt > now
			? data
			: null;
	} catch {
		return null;
	}
}

/** The grant comes from the same authorized network response, never from the in-app report cache. */
export function captureOfflineSummary(
	page: OfflineSummaryPage,
	scope: OfflineSummaryScope | null,
	response: Response
) {
	const savedAt = Date.now();
	const current = readOfflineSummaryScope();
	if (!scope || !current || !sameScope(current, scope)) return;
	const granted =
		response.ok &&
		response.headers.get('X-Zpos-Offline-Summary') === encodeURIComponent(scope.userId);
	if (!granted) {
		if (response.ok || response.status === 401 || response.status === 403) {
			try {
				localStorage.removeItem(key(page));
			} catch {
				/* Unavailable storage is already fail-closed. */
			}
		}
		return;
	}
	return (data: OfflineSummaryData) => {
		const active = readOfflineSummaryScope();
		if (!active || !sameScope(active, scope) || !validData(data)) return;
		try {
			const session = readOfflineSessionSnapshot();
			if (!session) return;
			const existing = readOfflineSummary(page, scope);
			if (existing && existing.savedAt > savedAt) return;
			const maxAge = isKasirRole(scope.role) ? 30 * 60_000 : 24 * 60 * 60_000;
			const expiresAt = Math.min(session.expiresAt, savedAt + maxAge);
			localStorage.setItem(
				key(page),
				JSON.stringify({ ...data, scope, savedAt, expiresAt } satisfies OfflineSummary)
			);
		} catch {
			// A snapshot is optional; it must never interrupt the authoritative online page.
		}
	};
}

export function clearOfflineSummaries() {
	try {
		localStorage.removeItem(key('beranda'));
		localStorage.removeItem(key('laporan'));
	} catch {
		// The session revision still prevents reading another session's copy.
	}
}

/** Only an unconfirmed, durably queued sale made AFTER the response can be safely added. */
export function summarizePendingSales(
	rows: readonly KioskPendingSale[],
	snapshot: Pick<OfflineSummary, 'startDate' | 'endDate' | 'income' | 'savedAt'>,
	shiftId?: string
) {
	let count = 0;
	let amount = 0;
	let reviewCount = 0;
	let canEstimate = true;
	const seen = new Set<string>();
	for (const row of rows) {
		const { sale, queuedAt } = row;
		if (
			(sale.payment !== 'tunai' && sale.payment !== 'qris') ||
			(shiftId !== undefined && sale.shiftId !== shiftId) ||
			!Number.isSafeInteger(queuedAt) ||
			!Number.isFinite(new Date(queuedAt).getTime()) ||
			seen.has(sale.id)
		)
			continue;
		const day = formatDateYmdWita(new Date(queuedAt));
		if (day < snapshot.startDate || day > snapshot.endDate) continue;
		seen.add(sale.id);
		if (row.review) {
			reviewCount++;
			continue;
		}
		const total = roundMoney(sale.lines.reduce((sum, line) => sum + line.qty * line.unitPrice, 0));
		if (!money(total) || total <= 0 || !money(amount + total)) continue;
		amount = roundMoney(amount + total);
		count++;
		// Older intents might already be included in the cached revenue after a lost response.
		canEstimate &&= queuedAt > snapshot.savedAt && row.attempts === 0;
	}
	const combined = roundMoney(snapshot.income + amount);
	return {
		count,
		amount,
		reviewCount,
		estimate: count > 0 && canEstimate && money(combined) ? combined : null
	};
}
