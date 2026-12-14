/**
 * Shared service for sesi_toko (store session) queries.
 * All DB access via per-resource route /api/sesi-toko.
 */

import { selectedBranch } from '$lib/stores/selectedBranch.svelte';
import type { KioskShiftControl, StoreShiftControl, TokoSession } from '$lib/types/store';
import { fetchWithCsrfRetry } from '$lib/utils/csrf';
import { MS_PER_DAY } from '$lib/constants/time';
import { notifyKioskShiftChanged } from './kioskOfflineReadiness';

const branch = () => selectedBranch.value || 'default';
const ACTIVE_SESSION_TTL_MS = MS_PER_DAY;
export const CATAT_SHIFT_KEY = 'zatiaras_catat_shift_v1';
let localShiftEpoch = 0;
export const shiftMutationEpoch = () => localShiftEpoch;

// Expire the offline hint and invalidate older in-flight lookups on this device.
function clearCatatShift() {
	localShiftEpoch++;
	try {
		localStorage.removeItem(CATAT_SHIFT_KEY);
	} catch {
		// Queue admission also requires a current, authorized Catat snapshot.
	}
}

interface CachedActiveSession {
	session: TokoSession;
	expiresAt: number;
}

function activeSessionKey(storeBranch: string) {
	return `active_store_session_${storeBranch}`;
}

export function getCachedActiveSession(storeBranch: string): TokoSession | null {
	if (typeof window === 'undefined') return null;
	const key = activeSessionKey(storeBranch);
	try {
		const raw = localStorage.getItem(key);
		if (!raw) return null;
		const cached = JSON.parse(raw) as CachedActiveSession;
		if (
			!cached.session?.is_active ||
			!Number.isFinite(cached.expiresAt) ||
			cached.expiresAt <= Date.now()
		) {
			localStorage.removeItem(key);
			return null;
		}
		return cached.session;
	} catch {
		localStorage.removeItem(key);
		return null;
	}
}

function cacheActiveSession(storeBranch: string, session: TokoSession | null): void {
	if (typeof window === 'undefined') return;
	const key = activeSessionKey(storeBranch);
	if (!session?.is_active) {
		localStorage.removeItem(key);
		return;
	}
	localStorage.setItem(
		key,
		JSON.stringify({ session, expiresAt: Date.now() + ACTIVE_SESSION_TTL_MS })
	);
}

type OnUnavailable = () => void;

// Only network and temporary server failures are eligible for a scoped local fallback.
async function requestShiftRead(url: string, onUnavailable?: OnUnavailable) {
	const response = await fetch(url, { cache: 'no-store' }).catch((cause: unknown) => {
		if (cause instanceof TypeError) onUnavailable?.();
		throw cause;
	});
	if (response.status === 429 || response.status >= 500) onUnavailable?.();
	return response;
}

// undefined means the server could not confirm the shift; null means it confirmed no shift.
async function fetchActiveShift(
	storeBranch: string,
	epoch: number,
	offlineFallback = false,
	onUnavailable?: OnUnavailable
): Promise<TokoSession | null | undefined> {
	const fallback = () =>
		offlineFallback && epoch === selectedBranch.contextEpoch
			? getCachedActiveSession(storeBranch)
			: undefined;
	if (typeof navigator !== 'undefined' && !navigator.onLine) return fallback();
	const qs = new URLSearchParams({ branch: storeBranch, is_active: 'true', limit: '1' });
	try {
		const res = await requestShiftRead(`/api/sesi-toko?${qs}`, onUnavailable).catch(
			(error: unknown) => {
				if (error instanceof TypeError) return null;
				throw error;
			}
		);
		if (!res) return fallback();
		if (!res.ok) return undefined;
		const rows: TokoSession[] = await res.json();
		if (epoch !== selectedBranch.contextEpoch) return undefined;
		const active = rows.find((row) => row.is_active) ?? null;
		cacheActiveSession(storeBranch, active);
		return active;
	} catch {
		return typeof navigator !== 'undefined' && !navigator.onLine ? fallback() : undefined;
	}
}

export function readActiveShift(onUnavailable?: OnUnavailable) {
	return fetchActiveShift(branch(), selectedBranch.contextEpoch, false, onUnavailable);
}

export async function getSesiAktif(): Promise<TokoSession | null> {
	return (await fetchActiveShift(branch(), selectedBranch.contextEpoch, true)) ?? null;
}

export interface SesiSummary {
	id: string;
	modalAwal: number;
	totalPemasukan: number;
	pemasukanTunai: number;
	pemasukanNonTunai: number;
	pengeluaranTunai: number;
	uangKasir: number;
	baris: number;
}

export async function getSesiSummary(sesiId: string): Promise<SesiSummary | null> {
	const qs = new URLSearchParams({ branch: branch(), summary: '1', id: sesiId }).toString();
	try {
		const res = await fetch(`/api/sesi-toko?${qs}`);
		if (!res.ok) return null;
		return (await res.json()) as SesiSummary;
	} catch {
		return null;
	}
}

export function coordinatedCashSummary(shift: KioskShiftControl['shift']) {
	const sales = shift.state === 'open' ? shift.salesSummary : null;
	return {
		modalAwal: shift.state === 'open' ? shift.openingCash : 0,
		totalPenjualan: (sales?.cashSales ?? 0) + (sales?.nonCashSales ?? 0),
		pemasukanTunai: (sales?.cashSales ?? 0) + (sales?.manualCashIn ?? 0),
		pemasukanNonTunai: sales?.nonCashSales ?? 0,
		pengeluaranTunai: sales?.manualCashOut ?? 0,
		uangKasir: sales?.expectedCash ?? 0
	};
}

function shiftControlUrl() {
	const query = new URLSearchParams({ control: '1' });
	if (selectedBranch.value) query.set('branch', selectedBranch.value);
	return `/api/sesi-toko?${query}`;
}

export async function readOwnerShiftControl(
	onUnavailable?: OnUnavailable
): Promise<StoreShiftControl | undefined> {
	const epoch = selectedBranch.contextEpoch;
	try {
		const response = await requestShiftRead(shiftControlUrl(), onUnavailable);
		if (!response.ok) return undefined;
		const control = (await response.json()) as StoreShiftControl;
		if (epoch !== selectedBranch.contextEpoch) return undefined;
		if (control?.source === 'd1' || (control?.source === 'kiosk' && control.shift)) return control;
		return undefined;
	} catch {
		return undefined;
	}
}

export async function readCashierShiftControl(
	onUnavailable?: OnUnavailable
): Promise<StoreShiftControl | undefined> {
	const epoch = selectedBranch.contextEpoch;
	try {
		const response = await requestShiftRead('/api/pos/kiosk?shift=1', onUnavailable);
		if (epoch !== selectedBranch.contextEpoch) return undefined;
		if (response.status === 401) return { source: 'd1' };
		if (!response.ok) return undefined;
		const control = (await response.json()) as KioskShiftControl;
		if (epoch !== selectedBranch.contextEpoch) return undefined;
		if (control.source !== 'kiosk' || control.cashierIdentity?.branch !== selectedBranch.value)
			return undefined;
		return control;
	} catch {
		return undefined;
	}
}

async function assertShiftResponse(response: Response, fallback: string) {
	if (response.ok) return;
	const detail = await response.json().catch(() => null);
	const message =
		detail && typeof detail.message === 'string' && detail.message
			? detail.message
			: `${fallback}: HTTP ${response.status}`;
	throw new Error(message);
}

export async function changeOwnerShift(
	action: 'open' | 'close',
	input: { id: string; openingCash?: number; pin?: string }
): Promise<void> {
	const response = await fetchWithCsrfRetry(shiftControlUrl(), {
		method: action === 'open' ? 'POST' : 'PATCH',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(input)
	});
	await assertShiftResponse(
		response,
		action === 'open' ? 'Gagal membuka toko' : 'Gagal menutup toko'
	);
	clearCatatShift();
	notifyKioskShiftChanged();
}

export async function changeCashierShift(
	cashier: NonNullable<KioskShiftControl['cashierIdentity']>,
	action: 'open' | 'close',
	input: { id: string; openingCash?: number; pin?: string }
): Promise<void> {
	const response = await fetchWithCsrfRetry('/api/pos/kiosk', {
		method: 'PATCH',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			...input,
			action,
			confirm: action === 'close',
			expectedBranch: cashier.branch,
			expectedUserId: cashier.userId
		})
	});
	await assertShiftResponse(
		response,
		action === 'open' ? 'Gagal membuka toko' : 'Gagal menutup toko'
	);
	clearCatatShift();
	notifyKioskShiftChanged();
}

export async function resetOwnerShiftPin(password: string, newPin: string): Promise<void> {
	const epoch = selectedBranch.contextEpoch;
	const response = await fetchWithCsrfRetry(shiftControlUrl(), {
		method: 'PUT',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ password, newPin })
	});
	await assertShiftResponse(response, 'Reset PIN belum terkonfirmasi');
	if (epoch !== selectedBranch.contextEpoch)
		throw new Error('Cabang berubah. Muat ulang status toko.');
	if ((await response.json())?.ok !== true) throw new Error('Reset PIN belum terkonfirmasi.');
}

export async function bukaToko(openingCash: number, openingTime: string): Promise<void> {
	const storeBranch = branch();
	const epoch = selectedBranch.contextEpoch;
	const response = await fetchWithCsrfRetry('/api/sesi-toko', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			branch: storeBranch,
			payload: {
				id: crypto.randomUUID(),
				kas_awal: openingCash,
				waktu_buka: openingTime,
				is_active: true
			}
		})
	});
	await assertShiftResponse(response, 'Gagal membuka toko');
	clearCatatShift();
	if (epoch === selectedBranch.contextEpoch) await getSesiAktif();
}

export async function tutupToko(sesiId: string, closingTime: string): Promise<void> {
	const storeBranch = branch();
	const response = await fetchWithCsrfRetry('/api/sesi-toko', {
		method: 'PATCH',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			branch: storeBranch,
			where: { id: sesiId },
			payload: { waktu_tutup: closingTime, is_active: false }
		})
	});
	await assertShiftResponse(response, 'Gagal menutup toko');
	clearCatatShift();
	cacheActiveSession(storeBranch, null);
}
