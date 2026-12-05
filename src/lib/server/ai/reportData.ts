import { branchContext, normalizeBranch } from '$lib/server/branchResolver';
import {
	buildCanonicalFactsFromRows,
	buildLaporanAggregate,
	canonicalProductName,
	loadCanonicalPeriodRows
} from '$lib/server/reportQueries';
import { loadStockPolicy } from '$lib/server/stock/stockPolicy';
import type { D1Database } from '@cloudflare/workers-types';
import {
	queryArchiveCoverage,
	queryBusyHours,
	queryConsumerTaste,
	queryProductMargins,
	queryShiftSummary,
	queryStockSnapshot
} from './reportSqlQueries';
import type {
	DailyPerformanceItem,
	DayAnalytics,
	FormattedMonth,
	ProductFact,
	ReportSqlResult,
	ServerReportData
} from './reportTypes';

export { buildReportContext } from './reportContextBuilder';
export type {
	DayAnalytics,
	FormattedMonth,
	RangeContext,
	ReportSqlResult,
	ServerReportData
} from './reportTypes';

const NON_CASH_METHODS = new Set(['non-tunai', 'nontunai', 'qris', 'transfer', 'debit']);

/** Bucket metode bayar laporan: POS hanya memisah tunai/non-tunai. */
function paymentBucket(metode: string | null): string {
	const value = (metode ?? '').trim().toLowerCase();
	// 'cash' = nilai tunai lama (lihat DetailTransaksiModal); nilai tak dikenal tidak ditebak.
	if (value === 'tunai' || value === 'cash') return 'tunai';
	if (NON_CASH_METHODS.has(value)) return 'non-tunai';
	return 'lainnya';
}

type CanonicalFacts = ReturnType<typeof buildCanonicalFactsFromRows>;

interface DailyFact {
	tanggal: string;
	pemasukan: number;
	pengeluaran: number;
	transaksi: number;
}

function aggregatePayments(canonicalFacts: CanonicalFacts): {
	pembayaran: Record<string, { nominal: number }>;
	monthlyPaymentsMap: Record<string, Record<string, { nominal: number }>>;
} {
	const monthlyPaymentsMap: Record<string, Record<string, { nominal: number }>> = {};
	const pembayaran: Record<string, { nominal: number }> = {};
	const addPayment = (bulan: string, metode: string, value: unknown) => {
		const nominal = Number(value) || 0;
		if (nominal === 0) return;
		const month = (monthlyPaymentsMap[bulan] ??= {});
		month[metode] = { nominal: (month[metode]?.nominal ?? 0) + nominal };
		pembayaran[metode] = { nominal: (pembayaran[metode]?.nominal ?? 0) + nominal };
	};
	for (const d of canonicalFacts.daily) {
		addPayment(d.tanggal.slice(0, 7), 'tunai', d.posTunai);
		addPayment(d.tanggal.slice(0, 7), 'non-tunai', d.posNonTunai);
	}
	for (const row of canonicalFacts.manualPayments) {
		addPayment(row.bulan, paymentBucket(row.metode), row.nominal);
	}
	return { pembayaran, monthlyPaymentsMap };
}

function byTerjual(a: ProductFact, b: ProductFact): number {
	return b.totalTerjual - a.totalTerjual || b.totalPendapatan - a.totalPendapatan;
}

function aggregateProducts(canonicalFacts: CanonicalFacts): {
	monthlyProducts: Map<string, Map<string, ProductFact>>;
	produkTerlaris: ProductFact[];
} {
	const addProduct = (map: Map<string, ProductFact>, nama: string, qty: number, gross: number) => {
		const current = map.get(nama) ?? { id: nama, nama, totalTerjual: 0, totalPendapatan: 0 };
		current.totalTerjual += qty;
		current.totalPendapatan += gross;
		map.set(nama, current);
	};
	const monthlyProducts = new Map<string, Map<string, ProductFact>>();
	const periodProducts = new Map<string, ProductFact>();
	for (const row of canonicalFacts.products) {
		const nama = canonicalProductName(row.nama);
		const qty = Number(row.totalTerjual) || 0;
		const gross = Number(row.totalPendapatan) || 0;
		let monthMap = monthlyProducts.get(row.bulan);
		if (!monthMap) {
			monthMap = new Map();
			monthlyProducts.set(row.bulan, monthMap);
		}
		addProduct(monthMap, nama, qty, gross);
		addProduct(periodProducts, nama, qty, gross);
	}
	return {
		monthlyProducts,
		produkTerlaris: [...periodProducts.values()].sort(byTerjual).slice(0, 10)
	};
}

function buildMonthlyData(
	dailyFacts: DailyFact[],
	monthlyPaymentsMap: Record<string, Record<string, { nominal: number }>>,
	monthlyProducts: Map<string, Map<string, ProductFact>>
): FormattedMonth[] {
	const monthlyTotals = new Map<
		string,
		{ pemasukan: number; pengeluaran: number; transaksi: number }
	>();
	for (const d of dailyFacts) {
		const bulan = d.tanggal.slice(0, 7);
		const current = monthlyTotals.get(bulan) ?? { pemasukan: 0, pengeluaran: 0, transaksi: 0 };
		current.pemasukan += d.pemasukan;
		current.pengeluaran += d.pengeluaran;
		current.transaksi += d.transaksi;
		monthlyTotals.set(bulan, current);
	}
	return [...monthlyTotals.entries()].map(([bulan, m]) => {
		const [year, month] = bulan.split('-');
		const dateObj = new Date(parseInt(year, 10), parseInt(month, 10) - 1, 1);
		const monthName = dateObj.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
		return {
			month: bulan,
			monthName,
			pemasukan: m.pemasukan,
			pengeluaran: m.pengeluaran,
			laba: m.pemasukan - m.pengeluaran,
			transaksi: m.transaksi,
			paymentMethods: monthlyPaymentsMap[bulan] || {},
			topProducts: [...(monthlyProducts.get(bulan)?.values() ?? [])].sort(byTerjual).slice(0, 3)
		};
	});
}

function buildDailyAnalytics(
	dailyFacts: DailyFact[],
	pendapatan: number,
	totalTransaksi: number
): {
	dailyPerformance: DailyPerformanceItem[];
	analytics: NonNullable<ServerReportData['analytics']>;
} {
	const dailyPerformance: DailyPerformanceItem[] = dailyFacts
		.filter((d) => d.pemasukan > 0 || d.transaksi > 0)
		.map((d) => {
			const parts = d.tanggal.split('-');
			const dateObj = new Date(
				parseInt(parts[0], 10),
				parseInt(parts[1], 10) - 1,
				parseInt(parts[2], 10)
			);
			const formattedDate = dateObj.toLocaleDateString('id-ID', {
				weekday: 'long',
				day: 'numeric',
				month: 'long'
			});
			return {
				date: d.tanggal,
				formattedDate,
				count: d.transaksi,
				revenue: d.pemasukan,
				avgTicket: d.transaksi > 0 ? d.pemasukan / d.transaksi : 0
			};
		});

	const totalDays = dailyPerformance.length;
	const avgTransactionsPerDay =
		totalDays > 0 ? dailyPerformance.reduce((s, d) => s + d.count, 0) / totalDays : 0;
	const avgRevenuePerDay = totalDays > 0 ? pendapatan / totalDays : 0;
	const avgTicketSize = totalTransaksi > 0 ? pendapatan / totalTransaksi : 0;

	let bestDay: DayAnalytics | null = null;
	let worstDay: DayAnalytics | null = null;
	if (dailyPerformance.length > 0) {
		const sorted = [...dailyPerformance].sort((a, b) => b.revenue - a.revenue);
		const best = sorted[0];
		const worst = sorted[sorted.length - 1];
		if (best && best.revenue > 0) {
			bestDay = {
				date: best.formattedDate,
				revenue: best.revenue,
				transactions: best.count,
				avgTicket: Math.round(best.avgTicket)
			};
		}
		if (worst && worst.revenue > 0) {
			worstDay = {
				date: worst.formattedDate,
				revenue: worst.revenue,
				transactions: worst.count,
				avgTicket: Math.round(worst.avgTicket)
			};
		}
	}

	return {
		dailyPerformance,
		analytics: {
			avgTransactionsPerDay: Math.round(avgTransactionsPerDay * 100) / 100,
			avgRevenuePerDay: Math.round(avgRevenuePerDay),
			avgTicketSize: Math.round(avgTicketSize),
			totalDays,
			bestDay,
			worstDay
		}
	};
}

/**
 * Tarik data agregasi laporan langsung lewat SQL engine Cloudflare D1.
 * Menghindari penarikan ribuan row mentah ke RAM Cloudflare Worker (anti OOM/CPU timeout).
 */
export async function fetchReportDataSql(
	rawDb: D1Database,
	requestedBranch: string,
	startYmd: string,
	endYmd: string
): Promise<ReportSqlResult> {
	const branchId = branchContext(normalizeBranch(requestedBranch));
	// Monitoring stok nonaktif: jangan kirim saldo basi sebagai fakta terkini ke model.
	const policy = await loadStockPolicy(rawDb, branchId);
	const stockMonitoringPaused = policy.mode === 'ignored';

	// Seluruh fakta finansial berasal dari sumber kanonik laporan (aktif + arsip).
	const [canonicalRows, jamRamai, stokBahan, marginProduk, seleraKonsumen, sesiToko, arsipSebelum] =
		await Promise.all([
			loadCanonicalPeriodRows(rawDb, branchId, startYmd, endYmd),
			queryBusyHours(rawDb, branchId, startYmd, endYmd),
			queryStockSnapshot(rawDb, branchId, stockMonitoringPaused),
			queryProductMargins(rawDb, branchId, startYmd, endYmd, stockMonitoringPaused),
			queryConsumerTaste(rawDb, branchId, startYmd, endYmd),
			queryShiftSummary(rawDb, branchId, startYmd, endYmd),
			queryArchiveCoverage(rawDb, branchId, startYmd)
		]);

	const canonicalFacts = buildCanonicalFactsFromRows(canonicalRows);
	const canonicalAggregate = await buildLaporanAggregate(
		rawDb,
		branchId,
		startYmd,
		endYmd,
		canonicalRows
	);

	// Arsip saja tetap terbaca; gagal sumber merambat sebagai error, bukan NO_DATA.
	const totalRecords = canonicalAggregate.transactions.length;
	if (totalRecords === 0) {
		return {
			hasData: false,
			totalRecords: 0,
			serverReportData: { stokBahan, sesiToko }
		};
	}

	const { pendapatan, pengeluaran, pajak, labaBersih } = canonicalAggregate.summary;
	const labaKotor = pendapatan - pengeluaran;
	const dailyFacts: DailyFact[] = canonicalFacts.daily.map((d) => ({
		tanggal: d.tanggal,
		pemasukan: Number(d.pemasukan) || 0,
		pengeluaran: Number(d.pengeluaran) || 0,
		transaksi: Number(d.transaksi) || 0
	}));
	// Transaksi penjualan: POS + pemasukan usaha manual (modal/lainnya tidak dihitung).
	const totalTransaksi = dailyFacts.reduce((sum, d) => sum + d.transaksi, 0);

	const { pembayaran, monthlyPaymentsMap } = aggregatePayments(canonicalFacts);
	const { monthlyProducts, produkTerlaris } = aggregateProducts(canonicalFacts);
	const requestedMonthlyData = buildMonthlyData(dailyFacts, monthlyPaymentsMap, monthlyProducts);
	const { dailyPerformance, analytics } = buildDailyAnalytics(
		dailyFacts,
		pendapatan,
		totalTransaksi
	);

	return {
		hasData: true,
		totalRecords,
		serverReportData: {
			summary: {
				pendapatan,
				pengeluaran,
				labaKotor,
				pajak,
				labaBersih,
				totalTransaksi,
				requestedMonthlyData
			},
			startDate: startYmd,
			endDate: endYmd,
			pembayaran,
			jamRamai,
			produkTerlaris,
			dailyPerformance,
			analytics,
			stokBahan,
			marginProduk,
			seleraKonsumen,
			sesiToko,
			...(arsipSebelum ? { rincianDetailAktifSaja: { arsipSebelum } } : {})
		}
	};
}
