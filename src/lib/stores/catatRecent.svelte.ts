import { getTodayWita, witaToUtcRange } from '$lib/utils/dateTime';
import { getPendingTransactions } from '$lib/utils/offline';
import { DataApiError, dbGet } from '$lib/services/dataApiClient';
import {
	captureOfflineRecords,
	readOfflineRecords,
	readRecordsScope
} from '$lib/services/offlineRecords';
import { sameCatatScope } from '$lib/services/catatShift';
import { pendingNeedsAttention } from '$lib/utils/offlineQueue';

interface CatatRecentTransaction {
	id?: string;
	tipe: 'in' | 'out' | string;
	deskripsi?: string;
	waktu: string;
	metode_bayar?: string;
	nominal?: number;
	localStatus?: 'pending' | 'review';
	[key: string]: unknown;
}

/** Aktivitas Catat hari ini: baris server/cache digabung antrean lokal perangkat. */
export function createCatatRecent() {
	let recentTransactions = $state<CatatRecentTransaction[]>([]);
	let isLoadingRecent = $state(false);
	let recentError = $state('');
	let serviceDown = $state(false);

	async function loadRecentTransactions(localOnly = false) {
		const today = getTodayWita();
		const { startUtc, endUtc } = witaToUtcRange(today);
		const scope = readRecordsScope();
		const current = () => sameCatatScope(scope, readRecordsScope());
		const cached = () =>
			(readOfflineRecords<CatatRecentTransaction>('catat')?.rows ?? []).filter(
				(row) => row.waktu >= startUtc && row.waktu <= endUtc
			);
		let rows: CatatRecentTransaction[] = [];
		try {
			isLoadingRecent = true;
			recentError = '';
			if (navigator.onLine && !localOnly) {
				const capture = captureOfflineRecords<CatatRecentTransaction>('catat', scope);
				rows = await dbGet<CatatRecentTransaction>(
					'buku_kas',
					{
						sumber: 'catat',
						start: startUtc,
						end: endUtc,
						direction: 'desc',
						limit: '5'
					},
					scope?.branch,
					capture.observe
				);
				capture.store(rows);
				serviceDown = false;
			} else {
				rows = cached();
			}
		} catch (err) {
			recentError = 'Gagal memuat aktivitas terbaru. Coba muat ulang.';
			if (
				err instanceof TypeError ||
				(err instanceof DataApiError && (err.status === 429 || err.status >= 500))
			) {
				serviceDown = true;
				rows = cached();
			} else {
				serviceDown = false;
			}
		}
		try {
			const pending: CatatRecentTransaction[] = scope
				? (await getPendingTransactions()).flatMap((row) => {
						if (
							row.branch !== scope.branch ||
							row.queued_catat_user_id !== scope.userId ||
							row.sumber !== 'catat' ||
							typeof row.waktu !== 'string' ||
							row.waktu < startUtc ||
							row.waktu > endUtc ||
							typeof row.id !== 'string' ||
							rows.some((entry) => entry.id === row.id)
						)
							return [];
						return [
							{
								id: row.id,
								waktu: row.waktu,
								tipe: row.tipe === 'out' ? 'out' : 'in',
								deskripsi: typeof row.deskripsi === 'string' ? row.deskripsi : undefined,
								metode_bayar: typeof row.metode_bayar === 'string' ? row.metode_bayar : undefined,
								nominal: typeof row.nominal === 'number' ? row.nominal : undefined,
								localStatus: pendingNeedsAttention(row) ? 'review' : 'pending'
							}
						];
					})
				: [];
			if (current())
				recentTransactions = [...pending, ...rows].sort((a, b) => b.waktu.localeCompare(a.waktu));
		} catch {
			if (current()) recentTransactions = rows;
		} finally {
			isLoadingRecent = false;
		}
	}

	return {
		get recentTransactions() {
			return recentTransactions;
		},
		get isLoadingRecent() {
			return isLoadingRecent;
		},
		get recentError() {
			return recentError;
		},
		get serviceDown() {
			return serviceDown;
		},
		loadRecentTransactions
	};
}
