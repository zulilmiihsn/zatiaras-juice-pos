<script lang="ts">
	import { fade } from 'svelte/transition';
	import Calculator from '@lucide/svelte/icons/calculator';
	import CupIcon from '$lib/components/icons/CupIcon.svelte';
	import TrendingUp from '@lucide/svelte/icons/trending-up';
	import TrendingDown from '@lucide/svelte/icons/trending-down';
	import Search from '@lucide/svelte/icons/search';
	import LayoutGrid from '@lucide/svelte/icons/layout-grid';
	import { formatRupiah } from '$lib/utils/currency';
	import type { Product } from '$lib/types/product';

	let {
		searchHppKeyword = $bindable(''),
		selectedPorsiView = $bindable<'all' | 'reguler' | 'jumbo'>('all'),
		filteredHppMenus,
		liveOverheadPerItem,
		getProductRecipeCost
	}: {
		searchHppKeyword: string;
		selectedPorsiView: 'all' | 'reguler' | 'jumbo';
		filteredHppMenus: Product[];
		liveOverheadPerItem: number;
		getProductRecipeCost: (productId: string | number, porsi?: 'reguler' | 'jumbo') => number;
	} = $props();
</script>

<!-- Sub-tab 1: Kalkulator HPP & Margin Menu -->
<div in:fade={{ duration: 120 }} class="flex flex-col gap-4">
	<!-- Controls: Full-width search and large touch target segmented buttons -->
	<div class="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
		<!-- Search Filter -->
		<div class="relative w-full sm:max-w-xs">
			<Search
				class="pointer-events-none absolute top-1/2 left-3.5 h-4.5 w-4.5 -translate-y-1/2 text-slate-400"
			/>
			<input
				type="text"
				aria-label="Cari menu resep HPP"
				class="min-h-[44px] w-full rounded-full border border-slate-200/80 bg-white/95 py-2.5 pr-4 pl-10 text-xs font-medium text-slate-900 shadow-xs backdrop-blur-md transition-all placeholder:text-slate-400 focus:border-pink-500 focus:ring-4 focus:ring-pink-500/20 focus:outline-none sm:text-sm"
				placeholder="Cari menu resep..."
				bind:value={searchHppKeyword}
			/>
		</div>

		<!-- Segmented Control for Porsi Size (Pill style) -->
		<div
			class="flex items-center gap-1 rounded-full border border-slate-200/80 bg-slate-100/90 p-1 shadow-2xs"
		>
			<button
				type="button"
				class="flex cursor-pointer items-center justify-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-bold transition-all duration-150 active:scale-95 sm:text-sm {selectedPorsiView ===
				'all'
					? 'bg-white text-pink-600 shadow-xs ring-1 ring-slate-200/60'
					: 'text-slate-600 hover:text-slate-900'}"
				onclick={() => (selectedPorsiView = 'all')}
			>
				<LayoutGrid class="h-3.5 w-3.5 sm:h-4 sm:w-4" />
				<span>Semua</span>
			</button>
			<button
				type="button"
				class="flex cursor-pointer items-center justify-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-bold transition-all duration-150 active:scale-95 sm:text-sm {selectedPorsiView ===
				'reguler'
					? 'bg-white text-pink-600 shadow-xs ring-1 ring-slate-200/60'
					: 'text-slate-600 hover:text-slate-900'}"
				onclick={() => (selectedPorsiView = 'reguler')}
			>
				<CupIcon class="h-3.5 w-3.5 sm:h-4 sm:w-4" strokeWidth={2.2} />
				<span>Reguler</span>
			</button>
			<button
				type="button"
				class="flex cursor-pointer items-center justify-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-bold transition-all duration-150 active:scale-95 sm:text-sm {selectedPorsiView ===
				'jumbo'
					? 'bg-white text-pink-600 shadow-xs ring-1 ring-slate-200/60'
					: 'text-slate-600 hover:text-slate-900'}"
				onclick={() => (selectedPorsiView = 'jumbo')}
			>
				<CupIcon class="h-4 w-4 sm:h-4.5 sm:w-4.5" strokeWidth={2.2} />
				<span>Jumbo</span>
			</button>
		</div>
	</div>

	<!-- Menu Grid List -->
	<div class="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-2">
		{#each filteredHppMenus as menu (menu.id)}
			{const overhead = $derived(Math.round(Number(liveOverheadPerItem || 0)))}
			{const hasJumbo = $derived(Number(menu.harga_jumbo || 0) > 0)}

			<!-- Reguler Calculations -->
			{const regRecipeCost = $derived(
				Math.round(Number(getProductRecipeCost(menu.id, 'reguler') || 0))
			)}
			{const regTotalHpp = $derived(regRecipeCost + overhead)}
			{const regMargin = $derived(Number(menu.harga || 0) - regTotalHpp)}
			{const regMarginPct = $derived(
				menu.harga > 0 ? Math.round((regMargin / menu.harga) * 100) : 0
			)}

			<!-- Jumbo Calculations -->
			{const jumboPrice = $derived(Number(menu.harga_jumbo || 0))}
			{const jumboRecipeCost = $derived(
				Math.round(Number(getProductRecipeCost(menu.id, 'jumbo') || 0))
			)}
			{const jumboTotalHpp = $derived(jumboRecipeCost + overhead)}
			{const jumboMargin = $derived(jumboPrice - jumboTotalHpp)}
			{const jumboMarginPct = $derived(
				jumboPrice > 0 ? Math.round((jumboMargin / jumboPrice) * 100) : 0
			)}

			<div
				class="group flex flex-col gap-3.5 rounded-2xl border border-slate-200/80 bg-white p-4 shadow-2xs transition-all hover:border-pink-200 hover:shadow-xs sm:p-5"
			>
				<!-- Header Menu -->
				<div class="flex items-center justify-between gap-2 border-b border-slate-100 pb-3">
					<span class="truncate text-base font-black text-slate-900">{menu.nama}</span>
					{#if hasJumbo}
						<span
							class="rounded-full bg-pink-100 px-2.5 py-0.5 text-[11px] font-extrabold text-pink-700"
						>
							2 Ukuran
						</span>
					{/if}
				</div>

				<!-- Section Porsi Reguler -->
				{#if selectedPorsiView === 'all' || selectedPorsiView === 'reguler'}
					<div
						class="flex flex-col justify-between gap-3 rounded-2xl border border-slate-100 bg-slate-50/50 p-3.5 sm:flex-row sm:items-center"
					>
						<div class="min-w-0 flex-1">
							<div class="flex items-center gap-2">
								<span class="flex items-center gap-1 text-xs font-bold text-slate-700 sm:text-sm">
									<CupIcon class="h-4 w-4 text-pink-500" strokeWidth={2.2} />
									Reguler
								</span>
								<span class="text-xs font-extrabold text-slate-900 sm:text-sm"
									>Rp {formatRupiah(menu.harga)}</span
								>
							</div>
							<div
								class="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs font-medium text-slate-500"
							>
								<span
									class="rounded-lg bg-white px-2 py-0.5 text-slate-700 ring-1 ring-slate-200/60"
									>Bahan: Rp {formatRupiah(regRecipeCost)}</span
								>
								<span>+</span>
								<span class="rounded-lg bg-pink-50 px-2 py-0.5 text-pink-700"
									>Beban: Rp {formatRupiah(overhead)}</span
								>
								<span>=</span>
								<span class="font-bold text-slate-900">HPP: Rp {formatRupiah(regTotalHpp)}</span>
							</div>
						</div>

						<div class="shrink-0 sm:text-right">
							<div
								class="inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-bold sm:text-sm {regMargin >=
								0
									? 'border border-emerald-200 bg-emerald-50 text-emerald-700'
									: 'border border-rose-200 bg-rose-50 text-rose-700'}"
							>
								{#if regMargin >= 0}
									<TrendingUp class="h-3.5 w-3.5 text-emerald-600" />
									<span>Untung Rp {formatRupiah(regMargin)} ({regMarginPct}%)</span>
								{:else}
									<TrendingDown class="h-3.5 w-3.5 text-rose-600" />
									<span>Rugi Rp {formatRupiah(Math.abs(regMargin))} ({regMarginPct}%)</span>
								{/if}
							</div>
						</div>
					</div>
				{/if}

				<!-- Section Porsi Jumbo (Jika Ada) -->
				{#if hasJumbo && (selectedPorsiView === 'all' || selectedPorsiView === 'jumbo')}
					<div
						class="flex flex-col justify-between gap-3 rounded-2xl border border-pink-100 bg-pink-50/30 p-3.5 sm:flex-row sm:items-center"
					>
						<div class="min-w-0 flex-1">
							<div class="flex items-center gap-2">
								<span class="flex items-center gap-1 text-xs font-bold text-pink-900 sm:text-sm">
									<CupIcon class="h-4.5 w-4.5 text-pink-600" strokeWidth={2.2} />
									Jumbo
								</span>
								<span class="text-xs font-extrabold text-pink-700 sm:text-sm"
									>Rp {formatRupiah(jumboPrice)}</span
								>
							</div>
							<div
								class="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs font-medium text-slate-500"
							>
								<span
									class="rounded-lg bg-white px-2 py-0.5 text-slate-700 ring-1 ring-slate-200/60"
									>Bahan: Rp {formatRupiah(jumboRecipeCost)}</span
								>
								<span>+</span>
								<span class="rounded-lg bg-pink-100 px-2 py-0.5 text-pink-800"
									>Beban: Rp {formatRupiah(overhead)}</span
								>
								<span>=</span>
								<span class="font-bold text-slate-900">HPP: Rp {formatRupiah(jumboTotalHpp)}</span>
							</div>
						</div>

						<div class="shrink-0 sm:text-right">
							<div
								class="inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-bold sm:text-sm {jumboMargin >=
								0
									? 'border border-emerald-200 bg-emerald-50 text-emerald-700'
									: 'border border-rose-200 bg-rose-50 text-rose-700'}"
							>
								{#if jumboMargin >= 0}
									<TrendingUp class="h-3.5 w-3.5 text-emerald-600" />
									<span>Untung Rp {formatRupiah(jumboMargin)} ({jumboMarginPct}%)</span>
								{:else}
									<TrendingDown class="h-3.5 w-3.5 text-rose-600" />
									<span>Rugi Rp {formatRupiah(Math.abs(jumboMargin))} ({regMarginPct}%)</span>
								{/if}
							</div>
						</div>
					</div>
				{/if}
			</div>
		{/each}
	</div>

	{#if filteredHppMenus.length === 0}
		<div
			class="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-200 bg-white py-16 text-center shadow-2xs"
		>
			<div
				class="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-pink-50 text-slate-400 shadow-xs ring-1 ring-pink-100"
			>
				<Calculator class="h-7 w-7 text-pink-500" />
			</div>
			{#if searchHppKeyword.trim()}
				<div class="text-base font-bold text-slate-800">Menu Tidak Ditemukan</div>
				<div class="mt-1 text-xs text-slate-400 sm:text-sm">
					Tidak ada menu resep yang cocok dengan kata kunci "{searchHppKeyword}".
				</div>
			{:else}
				<div class="text-base font-bold text-slate-800">Belum Ada Menu dengan Resep Bahan</div>
				<div class="mt-1 max-w-sm text-xs text-slate-400 sm:text-sm">
					Aktifkan "Metode Pengurangan Resep Bahan" pada menu di tab Menu untuk melihat rincian
					modal dan estimasi keuntungan.
				</div>
			{/if}
		</div>
	{/if}
</div>
