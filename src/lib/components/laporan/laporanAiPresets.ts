import Trophy from '@lucide/svelte/icons/trophy';
import BarChart3 from '@lucide/svelte/icons/bar-chart-3';
import Globe from '@lucide/svelte/icons/globe';
import Boxes from '@lucide/svelte/icons/boxes';
import Percent from '@lucide/svelte/icons/percent';
import Clock from '@lucide/svelte/icons/clock';

// Rekomendasi pertanyaan bersih, simpel & fokus kebutuhan bisnis kasir/pemilik
export const AI_SUGGESTIONS = [
	{
		id: 'omzet',
		title: 'Performa Penjualan',
		desc: 'Omzet, laba kotor & laba bersih hari ini',
		query:
			'Bagaimana performa penjualan toko hari ini? Berapa omzet, laba kotor, potongan biaya dan laba bersihnya?',
		icon: BarChart3
	},
	{
		id: 'terlaris',
		title: 'Menu Terlaris',
		desc: 'Produk paling laris & banyak terjual',
		query: 'Produk apa saja yang paling laris dan banyak terjual?',
		icon: Trophy
	},
	{
		id: 'stok',
		title: 'Stok Bahan Menipis',
		desc: 'Bahan kritis yang perlu segera restok',
		query:
			'Cek persediaan stok bahan baku toko saat ini. Apakah ada bahan yang stoknya menipis atau kritis di bawah ambang batas?',
		icon: Boxes
	},
	{
		id: 'margin',
		title: 'Margin Laba Menu',
		desc: 'Menu paling untung vs margin tipis',
		query:
			'Analisis HPP dan margin keuntungan tiap produk. Menu apa yang margin labanya paling tinggi dan mana yang tipis?',
		icon: Percent
	},
	{
		id: 'jam_ramai',
		title: 'Jam Ramai Toko',
		desc: 'Pola jam sibuk & pengunjung harian',
		query: 'Kapan jam paling ramai toko dan bagaimana performa transaksi per sesi kerja kasir?',
		icon: Clock
	},
	{
		id: 'tren_web',
		title: 'Riset Menu Viral',
		desc: 'Cari ide minuman tren di internet',
		query:
			'Lakukan riset web tentang tren minuman jus kekinian dan viral di internet, berikan ide inovasi produk baru untuk toko.',
		icon: Globe
	}
];

// Rekomendasi follow-up ringkas saat chat aktif
export const AI_QUICK_FOLLOW_UPS = [
	{ label: 'Cek Stok Kritis', query: 'Bahan apa saja yang stoknya kritis dan mendesak dibeli?' },
	{ label: 'Menu Paling Untung', query: 'Menu mana yang margin labanya paling besar?' },
	{ label: 'Jam Paling Sibuk', query: 'Jam berapa toko biasanya paling ramai?' },
	{ label: 'Riset Tren Web', query: 'Cari di web tren minuman segar yang viral saat ini.' }
];

export type AiSuggestion = (typeof AI_SUGGESTIONS)[number];
export type AiQuickFollowUp = (typeof AI_QUICK_FOLLOW_UPS)[number];
