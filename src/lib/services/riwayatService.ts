/**
 * Service data Riwayat transaksi (DRY) — dipakai oleh riwayat umum/kasir/pemilik.
 *
 * Murni data: tidak menyentuh state komponen (loading/toast). Caller yang bungkus
 * loading + try/catch + notifikasi.
 */
import { getTodayWita, rentangHariWitaUtc } from '$lib/utils/dateTime';
import { transactionService } from '$lib/services/transactionService';
import { decodeLedgerRevision } from '$lib/utils/ledgerRevision';
import type { BukuKasRecord, HistoryItem } from '$lib/types/laporan';
import type { DataPage, DataRecord } from '$lib/services/dataApiClient';
import { dbGet, dbGetPage } from '$lib/services/dataApiClient';
import { captureOfflineRecords, readOfflineRecords, readRecordsScope } from './offlineRecords';
import { decodeReceiptSnapshot } from '$lib/utils/receiptSnapshot';
import { readOfflineSummaryScope } from './offlineSummary';

/** Preset rentang Riwayat. Default 'hari-ini' = perilaku lama. */
export type RentangRiwayat = 'hari-ini' | '7-hari';

/**
 * Rentang UTC untuk preset, dalam zona WITA. Murni bila todayYmd diisi
 * (untuk tes deterministik); default tanggal WITA saat ini.
 * Definisi "7 hari" sama dengan tab Selesai Antrean: hari ini + 6 hari ke belakang.
 */
function rentangRiwayatUtc(
	rentang: RentangRiwayat = 'hari-ini',
	todayYmd: string = getTodayWita()
): { startUtc: string; endUtc: string } {
	return rentangHariWitaUtc(rentang === '7-hari' ? 7 : 1, todayYmd);
}

export interface RiwayatFilter {
	searchKeyword?: string;
	/** 'all' | 'qris' | 'tunai' — string longgar karena state komponen bertipe string. */
	filterPayment?: string;
	rentang?: RentangRiwayat;
}

function toHistoryItem(t: BukuKasRecord): HistoryItem {
	return {
		id: t.id,
		// Utamakan ref_transaksi_kasir_id (untuk cetak ulang/delete POS), fallback transaction_id
		transaction_id: t.ref_transaksi_kasir_id || t.transaction_id,
		nomor_harian: t.nomor_harian ?? null,
		tanggal_nomor: t.tanggal_nomor ?? null,
		idempotency_key: t.idempotency_key,
		receipt_snapshot: t.receipt_snapshot ?? null,
		waktu: t.waktu || t.created_at,
		nama: t.deskripsi || t.nama_pelanggan || t.nama || '-',
		nominal: t.nominal || 0,
		tipe: t.tipe || (t as unknown as Record<string, string>).type,
		sumber: t.sumber || 'catat',
		metode_bayar: t.metode_bayar || 'tunai',
		nama_pelanggan: t.nama_pelanggan || '',
		revision: decodeLedgerRevision(t.revision)
	};
}

interface RiwayatPage {
	items: HistoryItem[];
	nextCursor: string | null;
	hasMore: boolean;
}

function historyParams(filter: RiwayatFilter, limit: number): Record<string, string> {
	const params: Record<string, string> = { limit: String(limit) };
	if (filter.searchKeyword?.trim()) params.search = filter.searchKeyword.trim();
	if (filter.filterPayment && filter.filterPayment !== 'all')
		params.metode = filter.filterPayment === 'qris' ? 'qris' : 'tunai';
	return params;
}

function toRiwayatPage(page: DataPage<DataRecord>): RiwayatPage {
	const items = ((page.data ?? []) as unknown as BukuKasRecord[])
		.map(toHistoryItem)
		.filter((t) => t.nominal > 0);
	return { items, nextCursor: page.nextCursor, hasMore: page.hasMore };
}

export async function fetchRiwayatPesananByKey(key: string): Promise<HistoryItem | null> {
	const scope = readOfflineSummaryScope();
	if (!scope) throw new Error('Sesi kasir tidak tersedia. Masuk kembali untuk cetak struk.');
	const rows = await dbGet<BukuKasRecord & DataRecord>(
		'riwayat_pesanan',
		{ idempotency_key: key, rentang: '7-hari', limit: '1' },
		scope.branch
	);
	const active = readOfflineSummaryScope();
	if (
		active?.revision !== scope.revision ||
		active.branch !== scope.branch ||
		active.userId !== scope.userId
	) {
		throw new Error('Sesi kasir berubah. Buka kembali pesanan untuk cetak struk.');
	}
	const row = rows.find((item) => item.idempotency_key === key && item.sumber === 'pos');
	return row ? toHistoryItem(row) : null;
}

/** Operator history uses a bounded POS-only endpoint; ledger PIN gates remain independent. */
export async function fetchRiwayatPesananPage(
	filter: RiwayatFilter = {},
	cursor: string | null = null,
	limit = 50
): Promise<RiwayatPage> {
	const params = { ...historyParams(filter, limit), rentang: filter.rentang ?? 'hari-ini' };
	const scope = readRecordsScope();
	const fullFirstPage =
		!cursor &&
		!filter.searchKeyword?.trim() &&
		(!filter.filterPayment || filter.filterPayment === 'all');
	const capture = captureOfflineRecords<HistoryItem>('struk', scope);
	const page = toRiwayatPage(
		await dbGetPage('riwayat_pesanan', params, cursor, scope?.branch, capture.observe)
	);
	if (fullFirstPage) {
		const complete = page.items.flatMap((row) => {
			try {
				const snapshot = decodeReceiptSnapshot(row.receipt_snapshot);
				return row.sumber === 'pos' && snapshot
					? [{ ...row, receipt_snapshot: JSON.stringify(snapshot) }]
					: [];
			} catch {
				// An incomplete/old receipt stays online-only; never rebuild it from the catalog.
				return [];
			}
		});
		capture.store(complete.slice(0, 50));
	}
	return page;
}

export function readOfflineReceiptPage(filter: RiwayatFilter = {}) {
	const saved = readOfflineRecords<HistoryItem>('struk');
	const { startUtc, endUtc } = rentangRiwayatUtc(filter.rentang);
	const keyword = filter.searchKeyword?.trim().toLowerCase() ?? '';
	const items = (saved?.rows ?? []).filter((row) => {
		const localPayment = row.metode_bayar === 'tunai' ? 'tunai' : 'qris';
		const at = Date.parse(row.waktu);
		return (
			at >= Date.parse(startUtc) &&
			at <= Date.parse(endUtc) &&
			(!filter.filterPayment ||
				filter.filterPayment === 'all' ||
				filter.filterPayment === localPayment) &&
			(!keyword ||
				[row.nama, row.nama_pelanggan, String(row.nomor_harian ?? '')].some((value) =>
					value?.toLowerCase().includes(keyword)
				))
		);
	});
	return { items, nextCursor: null, hasMore: false, savedAt: saved?.savedAt ?? null };
}

/**
 * Riwayat halaman hari ini, terbaru dulu (waktu DESC, id DESC).
 * Filter tanggal/search/payment diterapkan SEBELUM limit di server,
 * sehingga pencarian menemukan transaksi di luar halaman pertama.
 */
export async function fetchTransaksiHariIniPage(
	filter: RiwayatFilter = {},
	cursor: string | null = null,
	limit = 50
): Promise<RiwayatPage> {
	const { rentang = 'hari-ini' } = filter;
	const { startUtc: start, endUtc: end } = rentangRiwayatUtc(rentang);
	const params: Record<string, string> = {
		...historyParams(filter, limit),
		start,
		end,
		direction: 'desc'
	};

	const page = await transactionService.getRowsPage('buku_kas', params, cursor);
	return toRiwayatPage(page);
}
