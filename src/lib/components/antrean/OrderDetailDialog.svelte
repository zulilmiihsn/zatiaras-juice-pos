<script lang="ts">
	import X from '@lucide/svelte/icons/x';
	import AppModal from '$lib/components/shared/AppModal.svelte';
	import NomorPesananLabel from '$lib/components/shared/NomorPesananLabel.svelte';
	import OrderItemsList from '$lib/components/antrean/OrderItemsList.svelte';
	import { formatTanggal, formatWaktu } from '$lib/components/antrean/orderTime';
	import { formatRupiah } from '$lib/utils/currency';
	import type { UiOrder } from '$lib/utils/orderQueueCards';

	let { card, open, onClose }: { card: UiOrder | undefined; open: boolean; onClose: () => void } =
		$props();
</script>

<AppModal {open} label="Detail pesanan" size="sm" align="center" panelClass="bg-white" {onClose}>
	{#if card}
		<div class="flex items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
			<h2 class="truncate text-base font-extrabold text-slate-900" id="antrean-detail-title">
				Detail pesanan {card.nama_pelanggan || 'Tanpa nama'}
			</h2>
			<button
				type="button"
				onclick={onClose}
				aria-label="Tutup detail pesanan"
				class="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-slate-100 text-slate-500 transition-all hover:bg-slate-200 hover:text-slate-800 active:scale-90"
			>
				<X class="h-4 w-4 stroke-[2.2]" />
			</button>
		</div>
		<div class="max-h-[70dvh] min-h-0 overflow-y-auto px-5 py-4">
			<NomorPesananLabel
				nomor={card.nomor_harian}
				menunggu={card.unsynced}
				kelas="text-3xl font-extrabold tabular-nums leading-none tracking-tight text-pink-700"
				kelasMenunggu="text-3xl font-extrabold tabular-nums leading-none tracking-tight text-amber-600"
			/>
			<p class="mt-1 text-xs text-slate-500">
				{formatTanggal(card.waktu)} · {formatWaktu(card.waktu)} WITA · {card.items.reduce(
					(n, i) => n + i.jumlah,
					0
				)} gelas
			</p>
			{#if card.unsynced}
				<p class="mt-2 text-xs font-bold text-amber-800">Belum tersinkron</p>
			{/if}
			<OrderItemsList items={card.items} varian="dialog" />
			<p class="border-t border-slate-100 pt-3 text-right text-sm font-extrabold text-slate-900">
				{card.nominal !== null ? `Total Rp${formatRupiah(card.nominal)}` : 'Total belum tersedia'}
			</p>
		</div>
	{/if}
</AppModal>
