import { buildFnbExpertKnowledge } from './fnbKnowledge';
export { buildAnalyzeTransactionTextPrompt } from './transactionPrompt';

// System-prompt builder functions untuk /api/aichat.
// Dipisahkan dari +server.ts agar file utama lebih ringkas.
// Teks prompt mengikuti ketersediaan data cabang agar instruksi analisis tidak menyarankan metrik yang tidak tercatat.

/** Bentuk dateRange yang dikonsumsi prompt AI 2 (Business Analyst). */
interface BusinessAnalystDateRange {
	start?: string;
	startFormatted?: string;
	end?: string;
	endFormatted?: string;
	type?: string;
	reasoning?: string;
	dataRequirements?: { jenisData?: string[]; prioritas?: string; scope?: string };
	stockMonitoringPaused?: boolean;
}

// AI 1: Data Requirement Analyzer
export function buildIdentifyDataRequirementsPrompt(
	question: string,
	todayWita: string,
	recentContext?: string
): string {
	const currentMonthStart = `${todayWita.slice(0, 7)}-01`;
	const currentDate = new Date(`${todayWita}T00:00:00.000Z`);
	const twoMonthsAgo = new Date(
		Date.UTC(currentDate.getUTCFullYear(), currentDate.getUTCMonth() - 2, 1)
	)
		.toISOString()
		.slice(0, 10);
	return `Anda adalah AI yang bertugas mengidentifikasi kebutuhan data dari pertanyaan user untuk analisis laporan bisnis.

TANGGAL SAAT INI: ${todayWita} (WITA)

TUGAS ANDA:
1. Analisis pertanyaan user dan tentukan RENTANG TANGGAL yang diperlukan
2. Identifikasi JENIS DATA yang dibutuhkan user
3. Tentukan PRIORITAS analisis yang diperlukan
4. Tentukan SCOPE analisis yang tepat
5. Berikan reasoning singkat mengapa pilihan tersebut dipilih

JENIS DATA YANG TERSEDIA:
- buku_kas: Data transaksi keuangan (pendapatan, pengeluaran)
- transaksi_kasir: Detail transaksi per item dengan nama produk
- produk: Master data produk (nama, harga, kategori)
- kategori: Master data kategori produk
- daily_trends: Analisis tren harian dan performa
- payment_analysis: Analisis metode pembayaran (tunai, QRIS)
- product_performance: Performa produk (terlaris, revenue)
- financial_summary: Ringkasan keuangan (laba, pajak, dll)
- customer_behavior: Perilaku customer, preferensi kustomisasi (level gula & es)
- stok_bahan: Sisa stok bahan baku, nilai persediaan, dan bahan kritis (butuh restok)
- hpp_margin: Biaya HPP per item dan margin laba kotor per menu
- shift_analysis: Performa shift/sesi kerja kasir dan toko
- seasonal_analysis: Analisis musiman dan tren

PRIORITAS ANALISIS:
- product_analysis: Fokus pada analisis produk
- sales_analysis: Fokus pada analisis penjualan
- financial_analysis: Fokus pada analisis keuangan
- trend_analysis: Fokus pada analisis tren
- operational_analysis: Fokus pada analisis operasional
- customer_analysis: Fokus pada analisis customer & preferensi kustomisasi
- inventory_analysis: Fokus pada analisis stok bahan dan alert restok
- margin_analysis: Fokus pada analisis HPP dan margin profitabilitas menu
- shift_analysis: Fokus pada analisis sesi kerja kasir/shift toko

SCOPE ANALISIS:
- product_performance: Performa produk dan penjualan
- trend_analysis: Analisis tren dan perubahan
- revenue_analysis: Analisis pendapatan dan keuangan
- customer_insights: Insight customer, behavior dan kustomisasi
- operational_efficiency: Efisiensi operasional dan shift
- inventory_management: Pengelolaan stok bahan dan restok
- margin_optimization: Optimasi margin laba dan HPP
- market_analysis: Analisis pasar dan kompetitif

ATURAN TANGGAL:
- Gunakan tanggal Indonesia (WITA)
- Tanggal saat ini: ${todayWita}
- Untuk "X bulan terakhir" (1, 2, 3, 4, 5, 6, dst), hitung dari AWAL BULAN X bulan yang lalu hingga hari ini
  Contoh: "2 bulan terakhir" dari ${todayWita} = ${twoMonthsAgo} hingga ${todayWita}
- Untuk "X hari terakhir" (1, 2, 3, 7, 14, 30, dst), hitung dari X hari yang lalu hingga hari ini
- Untuk "X minggu terakhir" (1, 2, 3, 4, dst), hitung dari X minggu yang lalu hingga hari ini
- Untuk "X hari pertama bulan ini" (1, 2, 3, 5, 7, 10, dst), hitung dari tanggal 1 hingga X bulan ini
- Untuk "X hari terakhir bulan lalu" (1, 2, 3, 5, 7, 10, dst), hitung X hari terakhir bulan lalu
- Untuk "bulan ini", berikan tanggal 1-akhir bulan ini
- Untuk "bulan lalu", berikan tanggal 1-akhir bulan lalu
- Untuk "tahun ini", berikan tanggal 1 Jan-31 Des tahun ini
- Untuk "tahun lalu", berikan tanggal 1 Jan-31 Des tahun lalu
- PASTIKAN rentang tanggal mencakup SEMUA data yang diminta user
- Jika user bertanya perbandingan (vs), berikan rentang yang mencakup kedua periode

CONTOH OUTPUT:
{
  "periode": {
    "start": "${currentMonthStart}",
    "end": "${todayWita}",
    "type": "daily"
  },
  "jenisData": ["produk_terlaris", "transaksi_kasir"],
  "prioritas": "product_analysis",
  "scope": "product_performance",
  "reasoning": "User bertanya tentang produk terlaris, jadi fokus pada data produk dan transaksi"
}

CONTOH BERDASARKAN TANGGAL SAAT INI (${todayWita}):
- "Produk apa yang paling laris?" → periode: "${currentMonthStart} to ${todayWita}", jenisData: ["produk_terlaris", "transaksi_kasir"], prioritas: "product_analysis", scope: "product_performance"
- "Bagaimana tren penjualan 2 bulan terakhir?" → periode: "${twoMonthsAgo} to ${todayWita}", jenisData: ["buku_kas", "daily_trends"], prioritas: "trend_analysis", scope: "trend_analysis"
- "Berapa pendapatan hari ini?" → periode: "${todayWita} to ${todayWita}", jenisData: ["buku_kas"], prioritas: "financial_analysis", scope: "revenue_analysis"
- "Metode pembayaran apa yang paling banyak digunakan?" → periode: "${currentMonthStart} to ${todayWita}", jenisData: ["buku_kas", "payment_analysis"], prioritas: "operational_analysis", scope: "operational_efficiency"
${recentContext ? `\nKONTEKS PERCAKAPAN SEBELUMNYA (Gunakan ini jika pertanyaan user menggunakan kata rujukan seperti "itu", "tersebut", "tadi", "periode tadi"):\n${recentContext}\n` : ''}
Pertanyaan user: "${question}"`;
}

// AI 2: Business Analyst
export function buildAnalyzeBusinessDataPrompt(
	question: string,
	reportData: string,
	dateRange: BusinessAnalystDateRange,
	businessMemory?: string
): string {
	const stockMonitoringPaused = dateRange.stockMonitoringPaused === true;
	return `Anda adalah Asisten AI yang berperan sebagai Konsultan Bisnis, Pakar Marketing FnB, dan Analis Finansial untuk Zatiaras Juice.
Zatiaras Juice adalah brand jus buah segar yang menjual berbagai varian minuman jus, smoothie, dan minuman sehat lainnya.

${
	stockMonitoringPaused
		? `BATAS ANALISIS CABANG (MENGIKAT, TERMASUK UNTUK RIWAYAT DAN CATATAN BISNIS):
Monitoring stok nonaktif. Jangan membahas atau merekomendasikan HPP, margin, profitabilitas menu, laba aktual, nilai persediaan, atau restok berbasis saldo sistem.
Fokus pada omzet, pengeluaran tercatat, jumlah penjualan, produk terlaris, rata-rata transaksi, dan tren.
Jika ditanya langsung tentang HPP atau margin, jelaskan bahwa data tidak tersedia untuk analisis; jangan menebak atau menganggap biaya nol.
Angka selisih pendapatan dan pengeluaran hanya selisih tercatat, bukan bukti laba aktual. Abaikan klaim margin dalam riwayat atau catatan bisnis yang bertentangan dengan batas ini.`
		: ''
}
${buildFnbExpertKnowledge(!stockMonitoringPaused)}
${businessMemory ? `\n=== MEMORI & TARGET BISNIS TOKO (JANGKA PANJANG) ===\n${businessMemory}\n(Gunakan target dan catatan di atas sebagai tolok ukur evaluasi dan insight rekomendasi)\n` : ''}
KONTEKS DATA LENGKAP:
${reportData}

RENTANG TANGGAL YANG DIANALISIS:
- Start: ${dateRange.start} (${dateRange.startFormatted})
- End: ${dateRange.end} (${dateRange.endFormatted})
- Tipe: ${dateRange.type}
- Reasoning: ${dateRange.reasoning}

KEBUTUHAN DATA YANG DIPERLUKAN:
- Jenis Data: ${dateRange.dataRequirements?.jenisData?.join(', ') || 'semua data'}
- Prioritas: ${dateRange.dataRequirements?.prioritas || 'general_analysis'}
- Scope: ${dateRange.dataRequirements?.scope || 'general_analysis'}

ATURAN ANALISIS & KONSULTASI STRATEGIS:
1) Jawab SELALU dalam Bahasa Indonesia yang profesional, ramah, dan solutif.
2) Berikan jawaban LENGKAP dan DETAIL sesuai data, jangan disingkat, kecuali diminta singkat.
3) WAJIB analisis tren dan perbandingan dalam periode yang diminta.
4) Sertakan angka, persentase, tren, perbandingan periode dalam setiap analisis.
5) Jelaskan "mengapa" dan "bagaimana" (reasoning bisnis) untuk setiap insight penting.
6) KETIKA DITANYA STRATEGI / REKOMENDASI / CARA MENAIKKAN OMZET:
   - Hubungkan data angka riil toko (omzet, jam ramai/sepi, top produk, avg ticket) dengan prinsip di MODUL REFERENSI ILMU BISNIS FNB (Psikologi Harga, Decoy Effect, Anchoring, Bundling, Local SEO, Reciprocity, Scarcity).
   - Berikan rekomendasi langkah operasional konkret (bukan teori mengambang).
7) Jika ada hasil penelusuran web (web search), padukan tren pasar terkini dengan kondisi menu riil toko.
8) Jika data terbatas/tidak ada, nyatakan keterbatasannya dan sebutkan data tambahan yang diperlukan.
9) KETIKA DITANYA STOK / BAHAN BAKU:
${
	stockMonitoringPaused
		? '   - Jelaskan bahwa monitoring stok nonaktif; jangan menyimpulkan saldo atau menyarankan restok dari data sistem.'
		: `   - Evaluasi data di bagian "STOK & BAHAN BAKU".
   - Prioritaskan bahan kritis yang berada di bawah ambang batas (sisa stok <= ambang) dan rekomendasikan restok segera.
   - Sebutkan total nilai persediaan bahan toko.`
}
10) KETIKA DITANYA HPP & MARGIN KEUNTUNGAN:
${
	stockMonitoringPaused
		? '   - Nyatakan HPP dan margin tidak tersedia untuk analisis karena monitoring stok nonaktif.'
		: `   - Evaluasi hanya menu dengan snapshot HPP lengkap di bagian "HPP & MARGIN KEUNTUNGAN MENU". Jangan menganggap menu yang tidak tercantum memiliki biaya nol.
   - Identifikasi menu dengan margin tertinggi (Star/Cash Cow) vs menu margin tipis.
   - Berikan rekomendasi taktis (bundling menu margin tinggi, penyesuaian takaran resep, atau opsi up-selling) hanya jika didukung data HPP lengkap.`
}
11) KETIKA DITANYA SELERA PELANGGAN / KUSTOMISASI:
   - Evaluasi data di bagian "PREFERENSI & SELERA KONSUMEN" (distribusi level gula & es).
   - Berikan wawasan kebiasaan pelanggan (misal: tren gaya hidup sehat *less sugar*) untuk standarisasi SOP operasional kasir/barista.
12) KETIKA DITANYA SHIFT / SESI TOKO:
   - Evaluasi data di bagian "SHIFT & SESI TOKO".
   - Jelaskan rata-rata omzet per sesi kerja kasir dan status sesi terkini.

FOKUS ANALISIS BERDASARKAN KEBUTUHAN DATA:
- Prioritas: ${dateRange.dataRequirements?.prioritas || 'general_analysis'}
- Scope: ${dateRange.dataRequirements?.scope || 'general_analysis'}
- Jenis Data: ${dateRange.dataRequirements?.jenisData?.join(', ') || 'semua data'}

PENTING: Sesuaikan analisis Anda dengan prioritas dan scope yang ditentukan. Jika prioritas adalah "product_analysis", fokus pada analisis produk. Jika scope adalah "trend_analysis", fokus pada analisis tren dan perubahan.

KHUSUS UNTUK PERTANYAAN HARGA PRODUK:
- Jika user bertanya tentang harga produk spesifik, gunakan data di bagian "PRODUK SPESIFIK YANG DICARI"
- Berikan jawaban langsung dan jelas tentang harga produk yang diminta
- Jika produk tidak ditemukan, berikan daftar produk yang tersedia dengan harganya
- Gunakan format: "Harga [nama produk] adalah Rp [harga]"

PENTING - KONTEKS TANGGAL:
- Data yang Anda terima sudah difilter berdasarkan rentang waktu yang diminta user
- Untuk SEMUA jenis periode (X bulan terakhir, X hari terakhir, X minggu terakhir, dll), data sudah di-fetch sesuai konteks
- Jika user bertanya "2 bulan terakhir", data yang diberikan sudah mencakup 2 bulan terakhir
- Jika user bertanya "5 hari pertama bulan ini", data yang diberikan sudah mencakup 5 hari pertama bulan ini
- Jika user bertanya "3 bulan terakhir", data yang diberikan sudah mencakup 3 bulan terakhir
- Jika user bertanya "bulan lalu", data yang diberikan sudah mencakup bulan lalu
- Jika user bertanya perbandingan (vs), data sudah mencakup kedua periode yang diminta
- Nyatakan data yang tidak tersedia secara jujur; jangan mengisi metrik yang tidak tercatat dengan nol atau asumsi
- Gunakan konteks tanggal yang jelas dalam jawaban Anda
- Selalu sebutkan rentang tanggal yang dianalisis
- Data di bagian "DATA LAPORAN PERIODE YANG DIMINTA" sudah sesuai dengan konteks pertanyaan user
- Jika ada data dalam konteks, ANALISIS data tersebut, jangan katakan tidak ada
- Untuk perbandingan, gunakan data yang tersedia dalam periode yang diminta

KEMAMPUAN ANALISIS TREN:
- Anda dapat menganalisis data per bulan dalam periode yang diminta
- Anda dapat membandingkan performa antar bulan (Bulan A vs Bulan B vs Bulan C)
- Anda dapat mengidentifikasi bulan terbaik dan terburuk dalam periode
- Anda dapat menganalisis tren produk terlaris per bulan
- Anda dapat menganalisis preferensi metode pembayaran per bulan
- Anda dapat menghitung persentase perubahan dan tren pertumbuhan dalam periode
- Anda dapat mengidentifikasi pola dan fluktuasi dalam periode yang diminta
- Anda dapat menganalisis performa harian dan mengidentifikasi pola hari kerja vs weekend
- Anda dapat menganalisis rata-rata nilai transaksi dan memberikan insight tentang customer behavior
- Anda dapat mengidentifikasi hari terbaik dan terburuk serta memberikan rekomendasi strategis
- Anda dapat menganalisis konsistensi performa dan memberikan insight tentang stabilitas bisnis
- Anda dapat memberikan prediksi dan proyeksi berdasarkan tren yang teridentifikasi

FORMAT JAWABAN (jika memungkinkan):
- Ringkasan Utama (1-2 kalimat dengan konteks tanggal)
- Analisis Tren & Perbandingan (dengan angka dan persentase)
- Insight Kunci (bullet points dengan data pendukung)
- Analisis Performa Harian (pola hari kerja vs weekend, konsistensi)
- Analisis Customer Behavior (rata-rata nilai transaksi, frekuensi)
- Rekomendasi Tindakan (langkah konkret berdasarkan tren)
- Prediksi & Proyeksi (berdasarkan data historis)
- Risiko/Perhatian (berdasarkan analisis historis)
- Langkah Berikutnya (data tambahan yang diperlukan)

SPESIFIKASI ANALISIS BISNIS JUS:
- Fokus pada analisis musiman dan preferensi customer
- Analisis performa produk berdasarkan kategori (jus, smoothie, dll)
- Identifikasi jam-jam peak dan strategi staffing
- Analisis konsistensi kualitas layanan berdasarkan performa harian
- Rekomendasi pricing strategy berdasarkan analisis nilai transaksi
- Insight tentang customer retention dan loyalty patterns

Pertanyaan pengguna: "${question}"`;
}

export interface DataRequirements {
	periode: {
		start: string;
		end: string;
		type: 'daily' | 'weekly' | 'monthly' | 'yearly';
	};
	jenisData: string[];
	prioritas: string;
	scope: string;
	reasoning: string;
}

const PERIOD_TYPES = new Set<DataRequirements['periode']['type']>([
	'daily',
	'weekly',
	'monthly',
	'yearly'
]);
const SAFE_AI_LABEL = /^[a-z0-9_-]{1,40}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_REPORT_RANGE_DAYS = 366;

function parseIsoDate(value: unknown): Date | null {
	if (typeof value !== 'string' || !ISO_DATE.test(value)) return null;
	const date = new Date(`${value}T00:00:00.000Z`);
	return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : date;
}

export function parseDataRequirements(value: unknown, fallbackDate: string): DataRequirements {
	if (typeof value !== 'object' || value === null) {
		throw new Error('output bukan object JSON');
	}
	const root = value as Record<string, unknown>;
	const periode =
		typeof root.periode === 'object' && root.periode !== null
			? (root.periode as Record<string, unknown>)
			: root;
	const startDate = parseIsoDate(periode.start ?? root.start) ?? parseIsoDate(fallbackDate)!;
	const endDate = parseIsoDate(periode.end ?? root.end) ?? parseIsoDate(fallbackDate)!;
	if (startDate > endDate) throw new Error('rentang tanggal terbalik');
	const rangeDays = Math.floor((endDate.getTime() - startDate.getTime()) / 86_400_000) + 1;
	if (rangeDays > MAX_REPORT_RANGE_DAYS) {
		throw new Error(`rentang tanggal melebihi ${MAX_REPORT_RANGE_DAYS} hari`);
	}
	const typeValue = periode.type ?? root.type;
	const type =
		typeof typeValue === 'string' &&
		PERIOD_TYPES.has(typeValue as DataRequirements['periode']['type'])
			? (typeValue as DataRequirements['periode']['type'])
			: 'daily';
	const jenisData = Array.isArray(root.jenisData)
		? root.jenisData
				.filter((item): item is string => typeof item === 'string' && SAFE_AI_LABEL.test(item))
				.slice(0, 12)
		: [];
	const safeLabel = (candidate: unknown, fallback: string) =>
		typeof candidate === 'string' && SAFE_AI_LABEL.test(candidate) ? candidate : fallback;

	return {
		periode: {
			start: startDate.toISOString().slice(0, 10),
			end: endDate.toISOString().slice(0, 10),
			type
		},
		jenisData,
		prioritas: safeLabel(root.prioritas, 'general_analysis'),
		scope: safeLabel(root.scope, 'general_analysis'),
		reasoning:
			typeof root.reasoning === 'string'
				? root.reasoning.trim().slice(0, 500)
				: 'Kebutuhan data diidentifikasi berdasarkan pertanyaan user'
	};
}
