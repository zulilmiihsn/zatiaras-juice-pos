import { formatDateYmdWita, getTodayWita, witaToUtcRange } from '$lib/utils/dateTime';
import { dbGet } from '$lib/services/dataApiClient';
import type { TopUsedIngredient } from '$lib/types';
import { captureOfflineSummary, readOfflineSummaryScope } from './offlineSummary';
import {
	getAvgTransaksiHarian,
	getJamRamaiMingguan,
	isStockMonitoringIgnored,
	numberField,
	stringField,
	type DashboardRow
} from './dashboardMetricsHelpers';

export async function fetchDashboardStats(branch: string, guard: () => boolean) {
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
}
