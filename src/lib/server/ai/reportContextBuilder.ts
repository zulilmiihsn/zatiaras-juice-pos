/**
 * Penyusun teks konteks laporan terstruktur untuk prompt asisten AI bisnis.
 * Murni transformasi data ke teks tanpa I/O atau ketergantungan SvelteKit.
 */

import { formatRupiah } from '$lib/utils/currency';
import type { RangeContext, ServerReportData, StokBahanSummary } from './reportTypes';
import { stripCashierCosts } from '../cashierCostAccess';

const PAYMENT_LABELS: Record<string, string> = {
	tunai: 'Tunai (Cash)',
	'non-tunai': 'Non-tunai (QRIS/transfer)',
	lainnya: 'Lainnya'
};

function formatPayments(payments: Record<string, { nominal: number }>): string[] {
	const total = Object.values(payments).reduce((sum, p) => sum + p.nominal, 0);
	return Object.entries(payments)
		.sort(([, a], [, b]) => b.nominal - a.nominal)
		.map(([method, p]) => {
			const share = total > 0 ? Math.round((p.nominal / total) * 1000) / 10 : 0;
			return `${PAYMENT_LABELS[method] || method}: Rp ${formatRupiah(p.nominal)} (${share}%)`;
		});
}

/**
 * Bangun teks konteks terstruktur untuk prompt AI Business Analyst.
 */
export function buildReportContext(
	reportData: ServerReportData,
	rangeContext: RangeContext,
	role?: string
): string {
	if (!reportData) return 'Tidak ada data laporan tersedia.';
	const serverReportData: ServerReportData = stripCashierCosts(role, reportData);
	const stock: Partial<StokBahanSummary> | undefined =
		reportData.stokBahan && stripCashierCosts(role, reportData.stokBahan);
	const stockValue = stock?.totalAsetStok;
	const stockMonitoringPaused = serverReportData.stokBahan?.monitoringPaused === true;

	return `
=== KONTEKS RENTANG WAKTU ===
PERIODE YANG DIMINTA USER:
- Rentang: ${rangeContext.requested.startFormatted} s.d. ${rangeContext.requested.endFormatted}
- Format: ${rangeContext.requested.start} s.d. ${rangeContext.requested.end}
- Tipe: ${rangeContext.requested.type}

=== KEBUTUHAN DATA YANG DIPERLUKAN ===
- Jenis Data: ${rangeContext.dataRequirements?.jenisData?.join(', ') || 'semua data'}
- Prioritas: ${rangeContext.dataRequirements?.prioritas || 'general_analysis'}
- Scope: ${rangeContext.dataRequirements?.scope || 'general_analysis'}

=== DATA LAPORAN PERIODE YANG DIMINTA (SUDAH DIFETCH SESUAI KONTEKS) ===
Rentang Waktu: ${serverReportData.startDate} s.d. ${serverReportData.endDate}
- Pendapatan: Rp ${formatRupiah(serverReportData.summary?.pendapatan) || '0'}
- Pengeluaran: Rp ${formatRupiah(serverReportData.summary?.pengeluaran) || '0'}
${stockMonitoringPaused ? '- Selisih pendapatan dan pengeluaran tercatat' : '- Laba Kotor'}: Rp ${formatRupiah(serverReportData.summary?.labaKotor) || '0'}
- Pajak: Rp ${formatRupiah(serverReportData.summary?.pajak) || '0'}
${stockMonitoringPaused ? '- Selisih tercatat setelah pajak (bukan laba bersih aktual)' : '- Laba Bersih'}: Rp ${formatRupiah(serverReportData.summary?.labaBersih) || '0'}
- Total Transaksi: ${serverReportData.summary?.totalTransaksi || '0'}

PENTING: Analisis hanya metrik yang tersedia. Data biaya yang tidak tercatat bukan biaya nol; selisih tercatat tidak membuktikan profitabilitas aktual.

=== DATA PER BULAN UNTUK PERIODE YANG DIMINTA ===
${
	(serverReportData.summary?.requestedMonthlyData || [])
		.map(
			(month) => `
Bulan ${month.monthName} (${month.month}):
- Pendapatan: Rp ${formatRupiah(month.pemasukan)}
- Pengeluaran: Rp ${formatRupiah(month.pengeluaran)}
${stockMonitoringPaused ? '- Selisih tercatat' : '- Laba'}: Rp ${formatRupiah(month.laba)}
- Total Transaksi: ${month.transaksi}
- Metode Pembayaran: ${formatPayments(month.paymentMethods).join(', ') || '-'}
- Top 3 Produk Terlaris: ${month.topProducts.map((p) => `${p.nama} (${p.totalTerjual} terjual, Rp ${formatRupiah(p.totalPendapatan)})`).join(', ')}
`
		)
		.join('\n') || '- (tidak ada data per bulan)'
}

=== RINCIAN PEMBAYARAN ===
${
	formatPayments(serverReportData.pembayaran || {})
		.map((line) => `- ${line}`)
		.join('\n') || '- (tidak ada)'
}

${
	serverReportData.rincianDetailAktifSaja
		? `CATATAN CAKUPAN: sebagian transaksi pada periode ini sudah diarsipkan (batas atas cakupan arsip ${serverReportData.rincianDetailAktifSaja.arsipSebelum}). Ringkasan, data bulanan, harian, pembayaran, dan produk terlaris sudah mencakup arsip; jam ramai, margin HPP per menu, selera konsumen, dan rata-rata omzet per shift hanya dari transaksi yang belum diarsipkan.
`
		: ''
}=== POLA WAKTU ===
Jam Ramai (Top 3):
${(serverReportData.jamRamai || []).map((s, i) => `- ${i + 1}. ${s}`).join('\n') || '- (tidak ada)'}

=== PRODUK & KATEGORI ===
Produk (sample): ${
		serverReportData.products
			?.slice(0, 5)
			.map((p) => p.nama)
			.join(', ') || '-'
	}
Kategori (sample): ${
		serverReportData.categories
			?.slice(0, 5)
			.map((c) => c.nama)
			.join(', ') || '-'
	}

${
	serverReportData.specificProduct
		? `
=== PRODUK SPESIFIK YANG DICARI ===
Nama: ${serverReportData.specificProduct.nama}
Harga: Rp ${formatRupiah(serverReportData.specificProduct.harga) || 'Tidak tersedia'}
ID: ${serverReportData.specificProduct.id}
`
		: ''
}

Top Produk Terlaris:
${(serverReportData.produkTerlaris || []).map((p, i) => `- ${i + 1}. ${p.nama} • ${p.totalTerjual} terjual • Rp ${formatRupiah(p.totalPendapatan)}`).join('\n') || '-'}

=== ANALISIS MENDALAM ===
Performa Harian:
- Rata-rata transaksi per hari: ${serverReportData.analytics?.avgTransactionsPerDay || 0} trx
- Rata-rata pendapatan per hari: Rp ${formatRupiah(serverReportData.analytics?.avgRevenuePerDay || 0)}
- Rata-rata nilai per transaksi: Rp ${formatRupiah(serverReportData.analytics?.avgTicketSize || 0)}
- Total hari aktif: ${serverReportData.analytics?.totalDays || 0} hari

Hari Terbaik: ${serverReportData.analytics?.bestDay ? `${serverReportData.analytics.bestDay.date} - Rp ${formatRupiah(serverReportData.analytics.bestDay.revenue)} (${serverReportData.analytics.bestDay.transactions} trx, avg Rp ${formatRupiah(serverReportData.analytics.bestDay.avgTicket)})` : 'Tidak ada data'}

Hari Terburuk: ${serverReportData.analytics?.worstDay ? `${serverReportData.analytics.worstDay.date} - Rp ${formatRupiah(serverReportData.analytics.worstDay.revenue)} (${serverReportData.analytics.worstDay.transactions} trx, avg Rp ${formatRupiah(serverReportData.analytics.worstDay.avgTicket)})` : 'Tidak ada data'}

Detail Performa Harian:
${
	(serverReportData.dailyPerformance || [])
		.map(
			(day) =>
				`- ${day.formattedDate}: ${day.count} trx, Rp ${formatRupiah(day.revenue)} (avg Rp ${formatRupiah(Math.round(day.avgTicket))})`
		)
		.join('\n') || '- (tidak ada data harian)'
}

=== STOK & BAHAN BAKU ===
${
	serverReportData.stokBahan?.monitoringPaused
		? 'Monitoring stok sedang dijeda untuk cabang ini. Jangan klaim saldo stok atau status aman/kritis. Data stok sistem bukan kondisi terkini.'
		: `Total Item Bahan Aktif: ${serverReportData.stokBahan?.totalItem || 0} bahan
${typeof stockValue === 'number' ? `Total Nilai Aset Stok Bahan: Rp ${formatRupiah(stockValue)}\n` : ''}Bahan Kritis (Stok <= Ambang Batas / Butuh Restok Segera):
${(serverReportData.stokBahan?.bahanKritis || []).map((b, i) => `- ${i + 1}. ${b.nama}: Sisa ${b.stok} ${b.satuan} (Ambang batas: ${b.ambang} ${b.satuan})`).join('\n') || '- (Semua stok bahan aman di atas ambang batas)'}`
}

=== HPP & MARGIN KEUNTUNGAN MENU ===
${
	role === 'kasir'
		? 'Data biaya dan margin tidak tersedia untuk akun kasir.'
		: stockMonitoringPaused
			? 'HPP dan margin tidak tersedia untuk analisis karena monitoring stok nonaktif. Jangan menghitung atau menyimpulkan margin, profitabilitas menu, maupun laba aktual. Fokus pada omzet, pengeluaran tercatat, volume penjualan, dan tren.'
			: `Menu dengan snapshot HPP lengkap pada seluruh transaksi menu dalam periode (maksimal 10):
${(serverReportData.marginProduk || []).map((m, i) => `- ${i + 1}. ${m.nama}: Margin ${m.marginPersen}% • Omzet Rp ${formatRupiah(m.omzet)} • HPP Rp ${formatRupiah(m.hpp)} • Laba Kotor Rp ${formatRupiah(m.labaKotor)}`).join('\n') || '- (Data HPP transaksi belum tercatat lengkap; margin tidak dapat disimpulkan)'}`
}

=== PREFERENSI & SELERA KONSUMEN ===
Pilihan Tingkat Kemanisan (Gula):
${(serverReportData.seleraKonsumen?.gula || []).map((g) => `- Gula ${g.level}: ${g.jumlah} pesanan`).join('\n') || '- (Tidak ada data kustomisasi gula)'}
Pilihan Tingkat Es:
${(serverReportData.seleraKonsumen?.es || []).map((e) => `- Es ${e.level}: ${e.jumlah} pesanan`).join('\n') || '- (Tidak ada data kustomisasi es)'}

=== SHIFT & SESI TOKO ===
Total Sesi Shift Toko: ${serverReportData.sesiToko?.totalSesi || 0} sesi
Rata-rata Omzet per Shift: Rp ${formatRupiah(serverReportData.sesiToko?.avgOmzetPerSesi || 0)}
${serverReportData.sesiToko?.sesiTerakhir ? `Sesi Terkini: Buka ${serverReportData.sesiToko.sesiTerakhir.waktuBuka}${serverReportData.sesiToko.sesiTerakhir.waktuTutup ? `, Tutup ${serverReportData.sesiToko.sesiTerakhir.waktuTutup}` : ' (Sedang Berjalan)'} • Kas Awal Rp ${formatRupiah(serverReportData.sesiToko.sesiTerakhir.kasAwal)}` : ''}
`;
}
