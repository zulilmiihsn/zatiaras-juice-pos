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

interface CachedActiveSession {
	session: TokoSession;
	expiresAt: number;
}

function activeSessionKey(storeBranch: string) {
	return `active_store_session_${storeBranch}`;
}

function getCachedActiveSession(storeBranch: string): TokoSession | null {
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

// undefined means the server could not confirm the shift; null means it confirmed no shift.
async function fetchActiveShift(
	storeBranch: string,
	epoch: number,
	offlineFallback = false
): Promise<TokoSession | null | undefined> {
	const fallback = () =>
		offlineFallback && epoch === selectedBranch.contextEpoch
			? getCachedActiveSession(storeBranch)
			: undefined;
	if (typeof navigator !== 'undefined' && !navigator.onLine) return fallback();
	const qs = new URLSearchParams({ branch: storeBranch, is_active: 'true', limit: '1' });
	try {
		const res = await fetch(`/api/sesi-toko?${qs}`).catch((error: unknown) => {
			if (error instanceof TypeError) return null;
			throw error;
		});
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

export function readActiveShift() {
	return fetchActiveShift(branch(), selectedBranch.contextEpoch);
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
		pemasukanTunai: sales?.cashSales ?? 0,
		pemasukanNonTunai: sales?.nonCashSales ?? 0,
		pengeluaranTunai: 0,
		uangKasir: sales?.expectedCash ?? 0
	};
}

function shiftControlUrl() {
	const query = new URLSearchParams({ control: '1' });
	if (selectedBranch.value) query.set('branch', selectedBranch.value);
	return `/api/sesi-toko?${query}`;
}

export async function readOwnerShiftControl(): Promise<StoreShiftControl | undefined> {
	const epoch = selectedBranch.contextEpoch;
	try {
		const response = await fetch(shiftControlUrl(), { cache: 'no-store' });
		if (!response.ok) return undefined;
		const control = (await response.json()) as StoreShiftControl;
		if (epoch !== selectedBranch.contextEpoch) return undefined;
		if (control?.source === 'd1' || (control?.source === 'kiosk' && control.shift)) return control;
		return undefined;
	} catch {
		return undefined;
	}
}

export async function readCashierShiftControl(): Promise<StoreShiftControl | undefined> {
	const epoch = selectedBranch.contextEpoch;
	try {
		const response = await fetch('/api/pos/kiosk?shift=1', { cache: 'no-store' });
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
	cacheActiveSession(storeBranch, null);
}
