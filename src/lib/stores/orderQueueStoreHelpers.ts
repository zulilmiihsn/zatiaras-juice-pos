import { browser } from '$app/environment';
import { getOfflineSessionBranch, readOfflineSessionSnapshot } from '$lib/auth/offlineSession';
import { userProfile } from '$lib/stores/userRole.svelte';
import type { OrderQueueItem } from '$lib/server/orderQueue/types';

export const OFFLINE_STATUS_MESSAGE =
	'Status tersimpan di perangkat ini. Sinkronkan saat koneksi kembali.';
export const FAILED_STATUS_MESSAGE =
	'Sebagian status belum tersinkron. Tekan Sinkronkan status untuk mencoba lagi.';
export const CONFLICT_STATUS_MESSAGE =
	'Pesanan berubah di perangkat lain atau sudah tidak tersedia. Daftar telah dimuat ulang; periksa statusnya.';
export const SESSION_STATUS_MESSAGE =
	'Masuk kembali saat online untuk menyinkronkan status pesanan.';

export function currentBranch(): string | null {
	if (!browser) return null;
	return getOfflineSessionBranch(readOfflineSessionSnapshot());
}

export function currentUserId(): string | null {
	try {
		const profile = userProfile.value as { id?: unknown; username?: unknown } | null;
		if (profile && typeof profile.id === 'string' && profile.id) return profile.id;
		if (profile && typeof profile.username === 'string' && profile.username)
			return profile.username;
		const snapshot = readOfflineSessionSnapshot();
		const user = snapshot?.user;
		if (user && typeof user.id === 'string' && user.id) return user.id;
		if (user && typeof user.username === 'string' && user.username) return user.username;
	} catch {
		return null;
	}
	return null;
}

export function scopeKey(branch: string, userId: string): string {
	return `${branch}\u0000${userId}`;
}

export function sortPending(items: OrderQueueItem[]): OrderQueueItem[] {
	return [...items].sort((a, b) => {
		if (a.waktu !== b.waktu) return a.waktu < b.waktu ? -1 : 1;
		const aId = a.buku_kas_id || a.idempotency_key;
		const bId = b.buku_kas_id || b.idempotency_key;
		return aId < bId ? -1 : aId > bId ? 1 : 0;
	});
}

export function mergePages(existing: OrderQueueItem[], next: OrderQueueItem[]): OrderQueueItem[] {
	const byKey = new Map(existing.map((item) => [item.idempotency_key, item]));
	for (const item of next) byKey.set(item.idempotency_key, item);
	return [...byKey.values()];
}
