import { addDaysYmd, getMonthEndYmd } from '$lib/utils/dateTime';
import { CACHE_TTL_MS } from '$lib/constants/cache';
import { calculateTaxes } from '$lib/services/taxService';
import { captureOfflineSummary, readOfflineSummaryScope } from './offlineSummary';

export type ReportPeriodType = 'daily' | 'weekly' | 'monthly' | 'yearly';

export function normalizeReportDateRange(dateRange: string, type: string): string {
	if (type === 'weekly') {
		const day = new Date(`${dateRange}T00:00:00Z`).getUTCDay();
		return addDaysYmd(dateRange, -day);
	}
	return dateRange;
}

export function getReportCacheOptions(type: string): Record<string, unknown> {
	const base = { backgroundRefresh: true, staleWhileRevalidate: true };
	const ttlMap: Record<string, number> = {
		daily: CACHE_TTL_MS.STANDARD,
		weekly: 15 * 60_000,
		monthly: 30 * 60_000,
		yearly: 60 * 60_000
	};
	return { ...base, ttl: ttlMap[type] || CACHE_TTL_MS.STANDARD };
}

function resolveReportRange(
	dateRange: string,
	type: ReportPeriodType
): {
	startDate: string;
	endDate: string;
} {
	switch (type) {
		case 'daily':
			if (dateRange.includes('_')) {
				const [startDate, endDate] = dateRange.split('_');
				return { startDate, endDate };
			}
			return { startDate: dateRange, endDate: dateRange };
		case 'weekly': {
			const day = new Date(`${dateRange}T00:00:00Z`).getUTCDay();
			const startDate = addDaysYmd(dateRange, -day);
			return { startDate, endDate: addDaysYmd(startDate, 6) };
		}
		case 'monthly':
			return { startDate: `${dateRange}-01`, endDate: getMonthEndYmd(dateRange) };
		case 'yearly':
			return { startDate: `${dateRange}-01-01`, endDate: `${dateRange}-12-31` };
		default:
			return { startDate: dateRange, endDate: dateRange };
	}
}

export async function fetchDashboardReport(params: {
	branch: string;
	dateRange: string;
	type: ReportPeriodType;
	acquireReportRead: () => () => boolean;
}) {
	const { branch, dateRange, type, acquireReportRead } = params;
	const { startDate, endDate } = resolveReportRange(dateRange, type);

	const aggParams = new URLSearchParams({
		branch,
		start_date: startDate,
		end_date: endDate
	}).toString();
	const scope = readOfflineSummaryScope();
	// Only an explicit report range can replace the last period viewed in Laporan.
	const isCurrentRead = acquireReportRead();
	const aggRes = await fetch(`/api/reports/aggregate?${aggParams}`, {
		cache: 'no-store'
	});
	const saveSummary = () =>
		captureOfflineSummary('laporan', scope?.branch === branch ? scope : null, aggRes);
	if (!aggRes.ok) {
		saveSummary();
		if (aggRes.status === 403) {
			const payload = (await aggRes.json().catch(() => null)) as {
				message?: unknown;
			} | null;
			if (payload?.message === 'PIN_REQUIRED') throw new Error('PIN_REQUIRED');
		}
		throw new Error(`Gagal memuat laporan (${aggRes.status})`);
	}
	const aggData = await aggRes.json();
	const serverSummary = (aggData?.summary ?? null) as {
		pendapatan?: number;
		pengeluaran?: number;
		saldo?: number;
		labaKotor?: number;
		pajak?: number;
		labaBersih?: number;
	} | null;
	const save = isCurrentRead() ? saveSummary() : undefined;
	if (
		typeof serverSummary?.pendapatan === 'number' &&
		typeof serverSummary?.pengeluaran === 'number'
	) {
		save?.({
			startDate,
			endDate,
			income: serverSummary.pendapatan,
			expenses: serverSummary.pengeluaran
		});
	}
	const serverTax = (aggData?.taxContext ?? null) as {
		breakdowns?: Array<{ nama: string; persentase: number; nominal: number }>;
		label?: string;
	} | null;
	const laporan: Record<string, unknown>[] = Array.isArray(aggData?.transactions)
		? aggData.transactions
		: [];

	const pemasukan = laporan.filter((t) => t.tipe === 'in');
	const pengeluaran = laporan.filter((t) => t.tipe === 'out');
	const totalPemasukan = pemasukan.reduce((s, t) => s + ((t.nominal as number) || 0), 0);
	const totalPengeluaran = pengeluaran.reduce((s, t) => s + ((t.nominal as number) || 0), 0);
	const labaKotor = totalPemasukan - totalPengeluaran;
	// Pajak + laba bersih memakai ringkasan server (konteks YTD + config persisted).
	const serverPajak = typeof serverSummary?.pajak === 'number' ? serverSummary.pajak : null;
	const serverBersih =
		typeof serverSummary?.labaBersih === 'number' ? serverSummary.labaBersih : null;
	const fallback = calculateTaxes(totalPemasukan, labaKotor);
	const breakdowns = Array.isArray(serverTax?.breakdowns)
		? serverTax.breakdowns
		: fallback.breakdowns.map((b) => ({
				nama: b.nama,
				persentase: b.persentase,
				nominal: b.nominalPajak
			}));

	return {
		data: {
			summary: {
				pendapatan: totalPemasukan,
				pengeluaran: totalPengeluaran,
				saldo: labaKotor,
				labaKotor,
				pajak: serverPajak ?? fallback.totalPajak,
				labaBersih: serverBersih ?? fallback.labaBersih,
				taxBreakdown: breakdowns,
				taxLabel: serverTax?.label ?? fallback.activeTaxesLabel
			},
			pemasukanUsaha: pemasukan.filter((t) => t.jenis === 'pendapatan_usaha'),
			pemasukanLain: pemasukan.filter((t) => t.jenis === 'lainnya'),
			bebanUsaha: pengeluaran.filter((t) => t.jenis === 'beban_usaha'),
			bebanLain: pengeluaran.filter((t) => t.jenis === 'lainnya'),
			transactions: laporan
		},
		etag: `${type}_${dateRange}_${Date.now()}`
	};
}
