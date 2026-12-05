import {
	formatDateYmdWita,
	getLastDaysYmdWita,
	getTodayWita,
	witaToUtcRange,
	WITA_TIME_ZONE
} from '$lib/utils/dateTime';
import { get as idbGet, update as idbUpdate } from 'idb-keyval';
import { dbGet } from '$lib/services/dataApiClient';
import { CACHE_TTL_MS } from '$lib/constants/cache';
import { MS_PER_DAY } from '$lib/constants/time';
import { bestEffortCache } from '$lib/utils/cachePersistence';

export type DashboardRow = Record<string, unknown>;

export interface DashboardSaleRow extends DashboardRow {
	waktu: string;
	transaction_id?: string | null;
}

export function numberField(row: DashboardRow, key: string, fallback = 0): number {
	const value = row[key];
	if (!value) return fallback;
	const number =
		typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
	return Number.isFinite(number) ? number : fallback;
}

export function stringField(row: DashboardRow, key: string, fallback = ''): string {
	const value = row[key];
	return typeof value === 'string' && value ? value : fallback;
}

// Monitoring stok nonaktif: lewati query inventaris agar saldo basi tidak diklaim current.
// Fail-safe ke tracked bila policy tidak dapat dibaca.
export async function isStockMonitoringIgnored(branch: string): Promise<boolean> {
	try {
		const response = await fetch(`/api/pengaturan/stok?branch=${encodeURIComponent(branch)}`, {
			headers: { Accept: 'application/json' },
			cache: 'no-store'
		});
		if (!response.ok) return false;
		const payload = (await response.json()) as { data?: { mode?: string } };
		return payload?.data?.mode === 'ignored';
	} catch {
		return false;
	}
}

async function getCachedPosKas7Hari(branch: string, guard: () => boolean) {
	if (!guard()) return [];
	const todayStr = getTodayWita();
	const cacheKey = `pos_kas_7hari_${branch}_${todayStr}`;
	const cached = await bestEffortCache(() =>
		idbGet<{ data: DashboardSaleRow[]; timestamp: number }>(cacheKey)
	);
	if (
		cached &&
		Array.isArray(cached.data) &&
		Date.now() - cached.timestamp < CACHE_TTL_MS.STANDARD
	) {
		return cached.data;
	}

	const labels = getLastDaysYmdWita(7);
	const { startUtc } = witaToUtcRange(labels[0]);
	const { endUtc } = witaToUtcRange(labels[6]);

	const result = await dbGet<DashboardSaleRow>(
		'pos_kas_7hari',
		{ start: startUtc, end: endUtc },
		branch
	);
	await bestEffortCache(() =>
		idbUpdate(cacheKey, (current) => (guard() ? { data: result, timestamp: Date.now() } : current))
	);
	return result;
}

export async function getAvgTransaksiHarian(branch: string, guard: () => boolean): Promise<number> {
	if (!guard()) return 0;
	const todayStr = getTodayWita();
	const cacheKey = `avg_transaksi_${branch}_${todayStr}`;
	const cached = await bestEffortCache(() =>
		idbGet<{ value: number; timestamp: number }>(cacheKey)
	);
	if (cached && typeof cached.value === 'number' && Date.now() - cached.timestamp < MS_PER_DAY) {
		return cached.value;
	}

	const kas7 = await getCachedPosKas7Hari(branch, guard);
	const labels = getLastDaysYmdWita(7);

	const perHari: Record<string, Set<string>> = {};
	labels.forEach((l) => (perHari[l] = new Set()));
	for (const t of kas7) {
		const date = formatDateYmdWita(t.waktu);
		if (perHari[date] && t.transaction_id) perHari[date].add(t.transaction_id);
	}
	const avg = Math.round(Object.values(perHari).reduce((s, set) => s + set.size, 0) / 7);
	await bestEffortCache(() =>
		idbUpdate(cacheKey, (current) => (guard() ? { value: avg, timestamp: Date.now() } : current))
	);
	return avg;
}

export async function getJamRamaiMingguan(branch: string, guard: () => boolean): Promise<string> {
	if (!guard()) return '';
	const todayStr = getTodayWita();
	const cacheKey = `jam_ramai_mingguan_${branch}_${todayStr}`;
	const cached = await bestEffortCache(() =>
		idbGet<{ value: string; timestamp: number }>(cacheKey)
	);
	if (cached && typeof cached.value === 'string' && Date.now() - cached.timestamp < MS_PER_DAY) {
		return cached.value;
	}

	const kas = await getCachedPosKas7Hari(branch, guard);
	const witaHour = new Intl.DateTimeFormat('en-US', {
		timeZone: WITA_TIME_ZONE,
		hour: '2-digit',
		hour12: false
	});
	const jamCount: Record<number, number> = {};
	for (const t of kas) {
		const jam = Number(witaHour.format(new Date(t.waktu)));
		jamCount[jam] = (jamCount[jam] || 0) + 1;
	}

	let peak = -1,
		maxCount = 0;
	for (const [jam, count] of Object.entries(jamCount)) {
		if (count > maxCount) {
			maxCount = count;
			peak = Number(jam);
		}
	}

	const result =
		peak >= 0 ? `${String(peak).padStart(2, '0')}.00–${String(peak + 1).padStart(2, '0')}.00` : '';

	await bestEffortCache(() =>
		idbUpdate(cacheKey, (current) => (guard() ? { value: result, timestamp: Date.now() } : current))
	);
	return result;
}
