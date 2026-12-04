import { selectedBranch } from '$lib/stores/selectedBranch.svelte';
import { smartCache, CACHE_KEYS } from '$lib/utils/cache';
import {
	addDaysYmd,
	formatDateYmdWita,
	getLastDaysYmdWita,
	getMonthEndYmd,
	getTodayWita,
	witaToUtcRange,
	WITA_TIME_ZONE
} from '$lib/utils/dateTime';
import { get as idbGet, update as idbUpdate } from 'idb-keyval';
import { dbGet } from '$lib/services/dataApiClient';
import { CACHE_TTL_MS, REPORT_CACHE_VERSION } from '$lib/constants/cache';
import type { TopUsedIngredient } from '$lib/types';
import { calculateTaxes } from '$lib/services/taxService';
import { MS_PER_DAY } from '$lib/constants/time';
import { bestEffortCache } from '$lib/utils/cachePersistence';
import { captureOfflineSummary, readOfflineSummaryScope } from './offlineSummary';

type DashboardRow = Record<string, unknown>;

interface DashboardSaleRow extends DashboardRow {
	waktu: string;
	transaction_id?: string | null;
}

function numberField(row: DashboardRow, key: string, fallback = 0): number {
	const value = row[key];
	if (!value) return fallback;
	const number =
		typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
	return Number.isFinite(number) ? number : fallback;
}

function stringField(row: DashboardRow, key: string, fallback = ''): string {
	const value = row[key];
	return typeof value === 'string' && value ? value : fallback;
}

// Monitoring stok nonaktif: lewati query inventaris agar saldo basi tidak diklaim current.
// Fail-safe ke tracked bila policy tidak dapat dibaca.
async function isStockMonitoringIgnored(branch: string): Promise<boolean> {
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

async function getAvgTransaksiHarian(branch: string, guard: () => boolean): Promise<number> {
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

async function getJamRamaiMingguan(branch: string, guard: () => boolean): Promise<string> {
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
			async () => {
				const date = getTodayWita();
				const { startUtc: startUTC, endUtc: endUTC } = witaToUtcRange(date);
				const scope = readOfflineSummaryScope();

				const qs = new URLSearchParams({
					branch,
					start: startUTC,
					end: endUTC
				}).toString();
				const res = await fetch(`/api/dashboard/stats?${qs}`);
				const payload = await res.json().catch(() => null);
				const save = captureOfflineSummary('beranda', scope?.branch === branch ? scope : null, res);
				if (!res.ok) {
					throw new Error(
						typeof payload?.message === 'string'
							? payload.message
							: `Gagal memuat statistik dashboard (${res.status})`
					);
				}
				if (!payload || !Array.isArray(payload.summary)) {
					throw new Error('Respons statistik dashboard tidak valid');
				}
				const { kasir = [], kas = [], summary } = payload;

				if (Array.isArray(summary) && summary.length) {
					const itemTerjual = summary.reduce(
						(s: number, row: DashboardRow) => s + numberField(row, 'jumlah_item'),
						0
					);
					const jumlahTransaksi = summary.reduce(
						(s: number, row: DashboardRow) => s + numberField(row, 'jumlah_transaksi'),
						0
					);
					const omzet = summary.reduce(
						(s: number, row: DashboardRow) => s + numberField(row, 'penjualan_kotor'),
						0
					);
					const hppTotal = summary.reduce(
						(s: number, row: DashboardRow) => s + numberField(row, 'total_hpp'),
						0
					);
					const penjualanTunai = summary.reduce(
						(s: number, row: DashboardRow) => s + numberField(row, 'penjualan_tunai'),
						0
					);
					const penjualanNonTunai = summary.reduce(
						(s: number, row: DashboardRow) => s + numberField(row, 'penjualan_nontunai'),
						0
					);

					save?.({ startDate: date, endDate: date, income: omzet, transactions: jumlahTransaksi });
					const avgTransaksi = await getAvgTransaksiHarian(branch, guard);
					const jamRamai = await getJamRamaiMingguan(branch, guard);
					const stockIgnored = await isStockMonitoringIgnored(branch);
					const [bahanRes, mutasiRes] = stockIgnored
						? [[], []]
						: await Promise.all([
								dbGet<DashboardRow>('bahan', { limit: '500' }, branch).catch(() => []),
								dbGet<DashboardRow>('bahan_mutasi', { limit: '500' }, branch).catch(() => [])
							]);

					const lowStockBahan = Array.isArray(bahanRes)
						? bahanRes.filter(
								(b) =>
									numberField(b, 'stok_saat_ini') <=
									numberField(b, 'ambang_stok', numberField(b, 'stok_minimum', 5))
							)
						: [];
					const lowStockCount = lowStockBahan.length;
					const lowStockNames = lowStockBahan
						.slice(0, 3)
						.map((b) => stringField(b, 'nama', stringField(b, 'nama_bahan', 'Bahan')));

					const todayYmd = getTodayWita();
					const usageByBahan: Record<string, number> = {};
					if (Array.isArray(mutasiRes)) {
						for (const m of mutasiRes) {
							if (m.created_at && m.delta_jumlah) {
								const mDate = formatDateYmdWita(String(m.created_at));
								if (mDate === todayYmd && Number(m.delta_jumlah) < 0) {
									const bId = stringField(m, 'bahan_id');
									if (bId) {
										usageByBahan[bId] =
											(usageByBahan[bId] || 0) + Math.abs(numberField(m, 'delta_jumlah'));
									}
								}
							}
						}
					}

					let topIngredients: TopUsedIngredient[] = [];
					if (Array.isArray(bahanRes) && bahanRes.length > 0) {
						topIngredients = bahanRes
							.map((b) => {
								const bId = stringField(b, 'id');
								const terpakai = usageByBahan[bId] || 0;
								const stok = numberField(b, 'stok_saat_ini');
								const ambang = numberField(b, 'ambang_stok', numberField(b, 'stok_minimum', 5));
								return {
									id: bId,
									nama: stringField(b, 'nama', 'Bahan'),
									satuan: stringField(b, 'satuan', 'item'),
									terpakai,
									stok_saat_ini: stok,
									ambang_stok: ambang,
									is_low: stok <= ambang
								};
							})
							.sort((a, b) => {
								if (b.terpakai !== a.terpakai) return b.terpakai - a.terpakai;
								if (a.is_low !== b.is_low) return a.is_low ? -1 : 1;
								return a.stok_saat_ini - b.stok_saat_ini;
							})
							.slice(0, 4);
					}

					return {
						itemTerjual,
						jumlahTransaksi,
						omzet,
						profit: omzet - hppTotal,
						totalItem: itemTerjual,
						avgTransaksi,
						jamRamai,
						penjualanTunai,
						penjualanNonTunai,
						lowStockCount,
						lowStockNames,
						topIngredients,
						weeklyIncome: [],
						weeklyMax: 1,
						bestSellers: []
					};
				}

				const itemTerjual = kasir.reduce(
					(s: number, t: DashboardRow) => s + numberField(t, 'jumlah', 1),
					0
				);
				const txIds = new Set(
					kas
						.map((t: DashboardRow) => t.transaction_id)
						.filter(Boolean)
						.map(String)
				);
				const jumlahTransaksi = txIds.size || kas.length;
				const omzet = kas.reduce((s: number, t: DashboardRow) => s + numberField(t, 'nominal'), 0);
				const pemasukan = kas
					.filter((t: DashboardRow) => t.tipe === 'in')
					.reduce((s: number, t: DashboardRow) => s + numberField(t, 'nominal'), 0);
				const pengeluaran = kas
					.filter((t: DashboardRow) => t.tipe === 'out')
					.reduce((s: number, t: DashboardRow) => s + numberField(t, 'nominal'), 0);

				const penjualanTunai = kas
					.filter((t: DashboardRow) => t.metode_bayar === 'tunai')
					.reduce((s: number, t: DashboardRow) => s + numberField(t, 'nominal'), 0);
				const penjualanNonTunai = kas
					.filter((t: DashboardRow) => t.metode_bayar === 'non-tunai' || t.metode_bayar === 'qris')
					.reduce((s: number, t: DashboardRow) => s + numberField(t, 'nominal'), 0);

				save?.({ startDate: date, endDate: date, income: omzet, transactions: jumlahTransaksi });
				const avgTransaksi = await getAvgTransaksiHarian(branch, guard);
				const jamRamai = await getJamRamaiMingguan(branch, guard);
				const stockIgnoredFallback = await isStockMonitoringIgnored(branch);
				const [bahanRes, mutasiRes] = stockIgnoredFallback
					? [[], []]
					: await Promise.all([
							dbGet<DashboardRow>('bahan', { limit: '500' }, branch).catch(() => []),
							dbGet<DashboardRow>('bahan_mutasi', { limit: '500' }, branch).catch(() => [])
						]);

				const lowStockBahan = Array.isArray(bahanRes)
					? bahanRes.filter(
							(b) =>
								numberField(b, 'stok_saat_ini') <=
								numberField(b, 'ambang_stok', numberField(b, 'stok_minimum', 5))
						)
					: [];
				const lowStockCount = lowStockBahan.length;
				const lowStockNames = lowStockBahan
					.slice(0, 3)
					.map((b) => stringField(b, 'nama', stringField(b, 'nama_bahan', 'Bahan')));

				const todayYmdFallback = getTodayWita();
				const usageByBahanFallback: Record<string, number> = {};
				if (Array.isArray(mutasiRes)) {
					for (const m of mutasiRes) {
						if (m.created_at && m.delta_jumlah) {
							const mDate = formatDateYmdWita(String(m.created_at));
							if (mDate === todayYmdFallback && Number(m.delta_jumlah) < 0) {
								const bId = String(m.bahan_id || '');
								if (bId) {
									usageByBahanFallback[bId] =
										(usageByBahanFallback[bId] || 0) + Math.abs(Number(m.delta_jumlah));
								}
							}
						}
					}
				}

				let topIngredientsFallback: TopUsedIngredient[] = [];
				if (Array.isArray(bahanRes) && bahanRes.length > 0) {
					topIngredientsFallback = bahanRes
						.map((b) => {
							const bId = String(b.id || '');
							const terpakai = usageByBahanFallback[bId] || 0;
							const stok = Number(b.stok_saat_ini ?? 0);
							const ambang = Number(b.ambang_stok ?? b.stok_minimum ?? 5);
							return {
								id: bId,
								nama: String(b.nama || 'Bahan'),
								satuan: String(b.satuan || 'item'),
								terpakai,
								stok_saat_ini: stok,
								ambang_stok: ambang,
								is_low: stok <= ambang
							};
						})
						.sort((a, b) => {
							if (b.terpakai !== a.terpakai) return b.terpakai - a.terpakai;
							if (a.is_low !== b.is_low) return a.is_low ? -1 : 1;
							return a.stok_saat_ini - b.stok_saat_ini;
						})
						.slice(0, 4);
				}

				return {
					itemTerjual,
					jumlahTransaksi,
					omzet,
					profit: pemasukan - pengeluaran,
					totalItem: itemTerjual,
					avgTransaksi,
					jamRamai,
					penjualanTunai,
					penjualanNonTunai,
					lowStockCount,
					lowStockNames,
					topIngredients: topIngredientsFallback,
					weeklyIncome: [],
					weeklyMax: 1,
					bestSellers: []
				};
			},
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

	async getReportData(
		dateRange: string,
		type: 'daily' | 'weekly' | 'monthly' | 'yearly',
		forceRefresh = false
	) {
		const branch = selectedBranch.value || 'default';
		const cacheKey = this.generateSmartCacheKey(type, dateRange, branch);
		const guard = smartCache.createCommitGuard(
			cacheKey,
			() => (selectedBranch.value || 'default') === branch
		);

		return smartCache.get(
			cacheKey,
			async () => {
				let startDate: string, endDate: string;
				switch (type) {
					case 'daily':
						if (dateRange.includes('_')) {
							[startDate, endDate] = dateRange.split('_');
						} else {
							startDate = endDate = dateRange;
						}
						break;
					case 'weekly': {
						const day = new Date(`${dateRange}T00:00:00Z`).getUTCDay();
						startDate = addDaysYmd(dateRange, -day);
						endDate = addDaysYmd(startDate, 6);
						break;
					}
					case 'monthly':
						startDate = `${dateRange}-01`;
						endDate = getMonthEndYmd(dateRange);
						break;
					case 'yearly':
						startDate = `${dateRange}-01-01`;
						endDate = `${dateRange}-12-31`;
						break;
					default:
						startDate = endDate = dateRange;
				}

				const aggParams = new URLSearchParams({
					branch,
					start_date: startDate,
					end_date: endDate
				}).toString();
				const scope = readOfflineSummaryScope();
				// Background monthly prefetch must not replace the last period viewed in Laporan.
				const read = type === 'daily' ? ++this.reportRead : null;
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
				const save = read === this.reportRead ? saveSummary() : undefined;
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
			},
			{ ...this.getCacheOptionsForType(type), forceRefresh, guard }
		);
	}

	generateSmartCacheKey(type: string, dateRange: string, branch: string) {
		return `smart_${type}_${REPORT_CACHE_VERSION}_${branch}_${this.normalizeDateRange(dateRange, type)}`;
	}

	private normalizeDateRange(dateRange: string, type: string): string {
		if (type === 'weekly') {
			const day = new Date(`${dateRange}T00:00:00Z`).getUTCDay();
			return addDaysYmd(dateRange, -day);
		}
		return dateRange;
	}

	private getCacheOptionsForType(type: string): Record<string, unknown> {
		const base = { backgroundRefresh: true, staleWhileRevalidate: true };
		const ttlMap: Record<string, number> = {
			daily: CACHE_TTL_MS.STANDARD,
			weekly: 15 * 60_000,
			monthly: 30 * 60_000,
			yearly: 60 * 60_000
		};
		return { ...base, ttl: ttlMap[type] || CACHE_TTL_MS.STANDARD };
	}
}

export const dashboardService = DashboardService.getInstance();
