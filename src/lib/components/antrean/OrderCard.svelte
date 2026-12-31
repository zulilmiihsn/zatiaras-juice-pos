<script lang="ts">
	import Check from '@lucide/svelte/icons/check';
	import Play from '@lucide/svelte/icons/play';
	import Undo2 from '@lucide/svelte/icons/undo-2';
	import WifiOff from '@lucide/svelte/icons/wifi-off';
	import NomorPesananLabel from '$lib/components/shared/NomorPesananLabel.svelte';
	import OrderContact from '$lib/components/antrean/OrderContact.svelte';
	import OrderItemsList from '$lib/components/antrean/OrderItemsList.svelte';
	import PrintWebOrderButton from '$lib/components/antrean/PrintWebOrderButton.svelte';
	import { formatTanggal, formatWaktu } from '$lib/components/antrean/orderTime';
	import { webOrders } from '$lib/stores/webOrders.svelte';
	import type { PreparationState } from '$lib/server/orderQueue/types';
	import { formatRupiah } from '$lib/utils/currency';
	import { isTodayWita } from '$lib/utils/dateTime';
	import type { UiOrder } from '$lib/utils/orderQueueCards';
	import { formatNomorHarian } from '$lib/utils/orderNumber';
	import { webOrderIdFromKey } from '$lib/utils/webOrderKey';

	let {
		card,
		activeTab,
		now,
		kioskOnly,
		syncing,
		onStatus,
		onDetail
	}: {
		card: UiOrder;
		activeTab: PreparationState;
		now: Date | null;
		kioskOnly: boolean;
		syncing: boolean;
		onStatus: (target: PreparationState) => void;
		onDetail: () => void;
	} = $props();

	const orderId = $derived(webOrderIdFromKey(card.idempotency_key));
</script>

<article
	class="rounded-[24px] border border-white/60 bg-white/90 p-4 shadow-xl backdrop-blur-lg md:p-5"
>
	<div class="flex items-start justify-between gap-3">
		<div class="min-w-0">
			<NomorPesananLabel
				nomor={card.nomor_harian}
				menunggu={card.unsynced}
				kelas="text-3xl font-extrabold tabular-nums leading-none tracking-tight text-pink-700"
				kelasMenunggu="text-3xl font-extrabold tabular-nums leading-none tracking-tight text-amber-600"
			/>
			<div class="mt-1 text-base font-extrabold wrap-anywhere text-slate-900">
				{card.nama_pelanggan || 'Tanpa nama'}
			</div>
			<div class="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-500">
				<span
					>{activeTab !== 'done' && now && isTodayWita(card.waktu, now)
						? 'Hari ini'
						: formatTanggal(card.waktu)}</span
				>
				<span aria-hidden="true">·</span>
				<span>{formatWaktu(card.waktu)} WITA</span>
				<span aria-hidden="true">·</span>
				<span>{card.items.reduce((n, i) => n + i.jumlah, 0)} gelas</span>
				{#if card.production}
					<span class="rounded-full bg-amber-50 px-2 py-1 font-bold text-amber-900">
						{card.production === 'device' ? 'Di HP ini · belum terkirim' : 'Menunggu sinkronisasi'}
					</span>
				{/if}
				{#if card.unsynced && card.production !== 'device'}
					<span
						class="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-800"
					>
						<WifiOff class="h-3 w-3" />
						Belum tersinkron
					</span>
				{/if}
			</div>
		</div>
		{#if activeTab === 'pending'}
			<div class="flex shrink-0 flex-col items-stretch gap-2">
				<button
					type="button"
					disabled={syncing}
					class="flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-full border border-sky-200 bg-white px-5 text-sm font-bold text-sky-700 shadow-2xs transition-all active:scale-95 disabled:cursor-wait disabled:opacity-60"
					onclick={() => onStatus('processing')}
					aria-label={`Mulai proses pesanan ${card.nama_pelanggan || card.idempotency_key}`}
				>
					<Play class="h-4 w-4 stroke-[2.5]" />
					{syncing ? 'Menyimpan' : 'Proses'}
				</button>
				<button
					type="button"
					disabled={syncing}
					class="flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-full bg-gradient-to-r from-emerald-600 to-emerald-500 px-5 text-sm font-bold text-white shadow-md transition-all active:scale-95 disabled:cursor-wait disabled:opacity-60"
					onclick={() => onStatus('done')}
					aria-label={`Tandai selesai pesanan ${card.nama_pelanggan || card.idempotency_key}`}
				>
					<Check class="h-4 w-4 stroke-[2.5]" />
					{syncing ? 'Menyimpan' : 'Selesai'}
				</button>
			</div>
		{:else if activeTab === 'processing'}
			<div class="flex shrink-0 flex-col items-stretch gap-2 sm:flex-row">
				{#if !kioskOnly && !card.unsynced}
					<PrintWebOrderButton orderKey={card.idempotency_key} />
				{/if}
				<button
					type="button"
					disabled={syncing}
					class="flex min-h-[44px] shrink-0 cursor-pointer items-center gap-1.5 rounded-full bg-gradient-to-r from-emerald-600 to-emerald-500 px-5 text-sm font-bold text-white shadow-md transition-all active:scale-95 disabled:cursor-wait disabled:opacity-60"
					onclick={() => onStatus('done')}
					aria-label={`Tandai selesai pesanan ${card.nama_pelanggan || card.idempotency_key}`}
				>
					<Check class="h-4 w-4 stroke-[2.5]" />
					{syncing ? 'Menyimpan' : 'Selesai'}
				</button>
			</div>
		{:else if !card.production}
			<button
				type="button"
				disabled={syncing}
				class="flex min-h-[44px] shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-slate-200 bg-white px-5 text-sm font-bold text-slate-700 shadow-2xs transition-all active:scale-95 disabled:cursor-wait disabled:opacity-60"
				onclick={() => onStatus('processing')}
				aria-label={`Buka kembali pesanan ${card.nama_pelanggan || card.idempotency_key}`}
			>
				<Undo2 class="h-4 w-4" />
				{syncing ? 'Menyimpan' : 'Buka kembali'}
			</button>
		{/if}
	</div>
	{#if orderId && !kioskOnly}
		<OrderContact {orderId} phone={webOrders.current?.contactFor(orderId)} />
	{/if}
	{#if activeTab === 'done'}
		<div
			class="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3"
		>
			<span class="text-sm font-bold text-slate-800">
				{card.nominal !== null ? `Total Rp${formatRupiah(card.nominal)}` : 'Total belum tersedia'}
			</span>
			<div class="flex flex-wrap items-center gap-2">
				{#if !kioskOnly && !card.unsynced}
					<PrintWebOrderButton orderKey={card.idempotency_key} />
				{/if}
				<button
					type="button"
					class="min-h-[44px] cursor-pointer rounded-full px-4 text-sm font-bold text-pink-700 hover:bg-pink-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pink-600"
					onclick={() => onDetail()}
					aria-label={`Lihat detail pesanan ${card.nama_pelanggan || formatNomorHarian(card.nomor_harian) || 'tanpa nama'}`}
				>
					Lihat detail
				</button>
			</div>
		</div>
	{:else}
		<OrderItemsList items={card.items} />
	{/if}
</article>
