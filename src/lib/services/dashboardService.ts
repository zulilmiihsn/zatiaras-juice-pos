import { selectedBranch } from '$lib/stores/selectedBranch.svelte';
import { smartCache, CACHE_KEYS } from '$lib/utils/cache';
import { formatDateYmdWita, getLastDaysYmdWita, witaToUtcRange } from '$lib/utils/dateTime';
import { dbGet } from '$lib/services/dataApiClient';
import { CACHE_TTL_MS, REPORT_CACHE_VERSION } from '$lib/constants/cache';
import { numberField, stringField, type DashboardRow } from './dashboardMetricsHelpers';
import { fetchDashboardStats } from './dashboardStatsHelpers';
import {
	fetchDashboardReport,
	getReportCacheOptions,
	normalizeReportDateRange,
	type ReportPeriodType
} from './dashboardReportHelpers';

export class DashboardService {
	private static instance: DashboardService;
	private reportRead = 0;

	static getInstance(): DashboardService {
		if (!DashboardService.instance) DashboardService.instance = new DashboardService();
		return DashboardService.instance;
	}

	async getDashboardStats(forceRefresh = false) {
		const branch = selectedBranch.value || 'default';
		const epoch = selectedBranch.contextEpoch;
		const guard = smartCache.createCommitGuard(
			`${CACHE_KEYS.DASHBOARD_STATS}_${branch}`,
			() => selectedBranch.value === branch && selectedBranch.contextEpoch === epoch
		);
		return smartCache.get(
			`${CACHE_KEYS.DASHBOARD_STATS}_${branch}`,
			() => fetchDashboardStats(branch, guard),
			{ ttl: CACHE_TTL_MS.DASHBOARD_OVERVIEW, backgroundRefresh: true, forceRefresh, guard }
		);
	}

	async getBestSellers(forceRefresh = false) {
		const branch = selectedBranch.value || 'default';
		const epoch = selectedBranch.contextEpoch;
		const guard = () => selectedBranch.value === branch && selectedBranch.contextEpoch === epoch;
		return smartCache.get(
			`${CACHE_KEYS.BEST_SELLERS}_${branch}`,
			async () => {
				const labels = getLastDaysYmdWita(7);
				const { startUtc } = witaToUtcRange(labels[0]);
				const { endUtc } = witaToUtcRange(labels[6]);

				const summaryItems = await dbGet(
					'best_sellers_summary',
					{ start: startUtc, end: endUtc },
					branch
				);
				if (summaryItems.length) {
					const combined = new Map<string, { nama: string; image: string; total_qty: number }>();
					for (const item of summaryItems) {
						const cleanName = String(item.nama_produk || '-')
							.replace(/\s*\((?:Jumbo|Reguler)\)/gi, '')
							.trim();
						const key = item.produk_id ? String(item.produk_id) : cleanName;
						const current = combined.get(key) || {
							nama: cleanName,
							image: String(item.image || item.gambar || ''),
							total_qty: 0
						};
						current.total_qty += Number(item.total_qty || 0);
						combined.set(key, current);
					}
					return Array.from(combined.values())
						.sort((a, b) => b.total_qty - a.total_qty)
						.slice(0, 3);
				}

				const items = await dbGet<DashboardRow>(
					'transaksi_kasir',
					{
						start: startUtc,
						end: endUtc
					},
					branch
				);
				const grouped: Record<string, number> = {};
				for (const item of items) {
					const productId = stringField(item, 'produk_id');
					if (!productId) continue;
					grouped[productId] = (grouped[productId] || 0) + numberField(item, 'jumlah', 1);
				}

				const topIds = Object.entries(grouped)
					.sort((a, b) => b[1] - a[1])
					.slice(0, 3)
					.map(([id]) => id);
				if (!topIds.length) return [];

				const allProducts = await dbGet<DashboardRow>('produk', {}, branch);
				return topIds.map((id) => {
					const prod = allProducts.find((p) => p.id === id);
					const cleanName = stringField(prod ?? {}, 'nama', '-')
						.replace(/\s*\((?:Jumbo|Reguler)\)/gi, '')
						.trim();
					return {
						nama: cleanName,
						image: stringField(prod ?? {}, 'gambar'),
						total_qty: grouped[id]
					};
				});
			},
			{ ttl: CACHE_TTL_MS.STANDARD, backgroundRefresh: true, forceRefresh, guard }
		);
	}

	async getWeeklyIncome(forceRefresh = false) {
		const branch = selectedBranch.value || 'default';
		const epoch = selectedBranch.contextEpoch;
		const guard = () => selectedBranch.value === branch && selectedBranch.contextEpoch === epoch;
		return smartCache.get(
			`${CACHE_KEYS.WEEKLY_INCOME}_${branch}`,
			async () => {
				const labels = getLastDaysYmdWita(7);
				const perHari: Record<string, number> = {};
				for (const tanggal of labels) {
					perHari[tanggal] = 0;
				}

				const { startUtc } = witaToUtcRange(labels[0]);
				const { endUtc } = witaToUtcRange(labels[6]);

				const summaryRows = await dbGet(
					'weekly_income_summary',
					{
						start: startUtc,
						end: endUtc
					},
					branch
				);
				if (summaryRows.length) {
					for (const row of summaryRows) {
						const tanggal = String(row.tanggal_penjualan || '');
						if (tanggal in perHari) perHari[tanggal] += Number(row.penjualan_kotor || 0);
					}
					const weeklyIncome = labels.map((l) => perHari[l] || 0);
					return { weeklyIncome, weeklyMax: Math.max(1, ...weeklyIncome) };
				}

				const rows = await dbGet<DashboardRow>(
					'buku_kas',
					{
						start: startUtc,
						end: endUtc,
						sumber: 'pos',
						tipe: 'in'
					},
					branch
				);
				for (const t of rows) {
					const d = new Date(String(t.waktu ?? ''));
					if (isNaN(d.getTime())) continue;
					const tanggal = formatDateYmdWita(d);
					if (tanggal in perHari) perHari[tanggal] += numberField(t, 'nominal');
				}

				const weeklyIncome = labels.map((l) => perHari[l] || 0);
				return { weeklyIncome, weeklyMax: Math.max(1, ...weeklyIncome) };
			},
			{ ttl: CACHE_TTL_MS.STANDARD, backgroundRefresh: true, forceRefresh, guard }
		);
	}

	async getReportData(dateRange: string, type: ReportPeriodType, forceRefresh = false) {
		const branch = selectedBranch.value || 'default';
		const cacheKey = this.generateSmartCacheKey(type, dateRange, branch);
		const guard = smartCache.createCommitGuard(
			cacheKey,
			() => (selectedBranch.value || 'default') === branch
		);

		return smartCache.get(
			cacheKey,
			() =>
				fetchDashboardReport({
					branch,
					dateRange,
					type,
					acquireReportRead: () => {
						const read = type === 'daily' ? ++this.reportRead : null;
						return () => read === this.reportRead;
					}
				}),
			{ ...getReportCacheOptions(type), forceRefresh, guard }
		);
	}

	generateSmartCacheKey(type: string, dateRange: string, branch: string) {
		return `smart_${type}_${REPORT_CACHE_VERSION}_${branch}_${normalizeReportDateRange(dateRange, type)}`;
	}
}

export const dashboardService = DashboardService.getInstance();
