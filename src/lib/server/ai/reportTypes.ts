/**
 * Kontrak tipe data laporan server untuk konteks analisis asisten AI.
 * Hanya berisi definisi tipe murni tanpa dependensi runtime atau DB.
 */

export interface FormattedMonth {
	month: string;
	monthName: string;
	pemasukan: number;
	pengeluaran: number;
	laba: number;
	transaksi: number;
	paymentMethods: Record<string, { nominal: number }>;
	topProducts: ProductFact[];
}

export interface RangeContext {
	requested: {
		start: string;
		end: string;
		startFormatted: string;
		endFormatted: string;
		type: string;
	};
	dataRequirements: {
		jenisData: string[];
		prioritas: string;
		scope: string;
	};
}

export interface DayAnalytics {
	date: string;
	revenue: number;
	transactions: number;
	avgTicket: number;
}

export interface DailyPerformanceItem {
	date: string;
	formattedDate: string;
	count: number;
	revenue: number;
	avgTicket: number;
}

export interface ProductFact {
	id: string;
	nama: string;
	totalTerjual: number;
	totalPendapatan: number;
}

export interface StokBahanSummary {
	totalItem: number;
	totalAsetStok: number;
	bahanKritis: { nama: string; stok: number; ambang: number; satuan: string }[];
	monitoringPaused?: boolean;
}

export interface MarginProdukItem {
	nama: string;
	omzet: number;
	hpp: number;
	labaKotor: number;
	marginPersen: number;
}

export interface SeleraKonsumenSummary {
	gula: { level: string; jumlah: number }[];
	es: { level: string; jumlah: number }[];
}

export interface SesiTokoSummary {
	totalSesi: number;
	avgOmzetPerSesi: number;
	sesiTerakhir?: {
		waktuBuka: string;
		waktuTutup?: string | null;
		kasAwal: number;
		isActive: boolean;
	};
}

export interface ServerReportData {
	summary?: {
		pendapatan?: number;
		pengeluaran?: number;
		labaKotor?: number;
		pajak?: number;
		labaBersih?: number;
		totalTransaksi?: number;
		requestedMonthlyData?: FormattedMonth[];
	};
	startDate?: string;
	endDate?: string;
	pembayaran?: Record<string, { nominal: number }>;
	jamRamai?: string[];
	products?: { id: string; nama: string; harga: number }[];
	categories?: { id: string; nama: string }[];
	addons?: { id: string; nama: string; harga: number }[];
	specificProduct?: { nama: string; harga: number; id: string } | null;
	produkTerlaris?: { nama: string; totalTerjual: number; totalPendapatan: number }[];
	/** Rentang menyentuh data terarsip: jam ramai, margin, selera, omzet shift hanya data aktif. */
	rincianDetailAktifSaja?: { arsipSebelum: string };
	analytics?: {
		avgTransactionsPerDay?: number;
		avgRevenuePerDay?: number;
		avgTicketSize?: number;
		totalDays?: number;
		bestDay?: DayAnalytics | null;
		worstDay?: DayAnalytics | null;
	};
	dailyPerformance?: DailyPerformanceItem[];
	stokBahan?: StokBahanSummary;
	marginProduk?: MarginProdukItem[];
	seleraKonsumen?: SeleraKonsumenSummary;
	sesiToko?: SesiTokoSummary;
	dataRequirements?: {
		jenisData?: string[];
		prioritas?: string;
		scope?: string;
	};
	[key: string]: unknown;
}

export interface ReportSqlResult {
	hasData: boolean;
	totalRecords: number;
	serverReportData: ServerReportData;
}
