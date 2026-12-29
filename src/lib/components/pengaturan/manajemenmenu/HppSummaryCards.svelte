<script lang="ts">
	import Calculator from '@lucide/svelte/icons/calculator';
	import CupIcon from '$lib/components/icons/CupIcon.svelte';
	import Target from '@lucide/svelte/icons/target';
	import Scale from '@lucide/svelte/icons/scale';
	import { formatRupiah } from '$lib/utils/currency';

	let {
		liveTotalOverhead,
		liveOverheadPerItem,
		bepDailyCups,
		bepMonthlyCups,
		liveTargetPenjualan
	}: {
		liveTotalOverhead: number;
		liveOverheadPerItem: number;
		bepDailyCups: number;
		bepMonthlyCups: number;
		liveTargetPenjualan: number;
	} = $props();
</script>

<!-- Top Summary Bento Cards (Compact 2x2 on mobile, 4-col on desktop) -->
<div class="mb-5 grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4">
	<!-- Card 1: Total Beban Operasional -->
	<div
		class="group relative overflow-hidden rounded-xl border border-slate-200/80 bg-white p-3 shadow-2xs transition-all hover:border-pink-200 hover:shadow-xs sm:rounded-2xl sm:p-4"
	>
		<div class="mb-1.5 flex items-center justify-between">
			<span
				class="truncate text-[10px] font-bold tracking-wider text-slate-500 uppercase sm:text-xs"
				>Beban Operasional</span
			>
			<div
				class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-pink-50 text-pink-600 ring-1 ring-pink-100 transition-transform group-hover:scale-105 sm:h-8 sm:w-8 sm:rounded-xl"
			>
				<Calculator class="h-3.5 w-3.5 sm:h-4 sm:w-4" />
			</div>
		</div>
		<div class="truncate text-lg font-black tracking-tight text-slate-900 sm:text-2xl">
			Rp {formatRupiah(Math.round(liveTotalOverhead))}
		</div>
		<p class="mt-0.5 truncate text-[10px] font-medium text-slate-400 sm:text-[11px]">
			Total pos biaya operasional/bln
		</p>
	</div>

	<!-- Card 2: Numpang Modal per Gelas -->
	<div
		class="group relative overflow-hidden rounded-xl border border-pink-100 bg-pink-50/40 p-3 shadow-2xs transition-all hover:border-pink-300 hover:shadow-xs sm:rounded-2xl sm:p-4"
	>
		<div class="mb-1.5 flex items-center justify-between">
			<span class="truncate text-[10px] font-bold tracking-wider text-pink-700 uppercase sm:text-xs"
				>Beban per Porsi</span
			>
			<div
				class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-pink-500 text-white shadow-xs shadow-pink-500/30 transition-transform group-hover:scale-105 sm:h-8 sm:w-8 sm:rounded-xl"
			>
				<CupIcon class="h-3.5 w-3.5 sm:h-4 sm:w-4" strokeWidth={2.2} />
			</div>
		</div>
		<div class="truncate text-lg font-black tracking-tight text-pink-700 sm:text-2xl">
			Rp {formatRupiah(liveOverheadPerItem)}
		</div>
		<p class="mt-0.5 truncate text-[10px] font-medium text-pink-600/70 sm:text-[11px]">
			Beban tetap per gelas
		</p>
	</div>

	<!-- Card 3: Target Titik Impas (BEP) -->
	<div
		class="group relative overflow-hidden rounded-xl border border-amber-200/80 bg-amber-50/40 p-3 shadow-2xs transition-all hover:border-amber-300 hover:shadow-xs sm:rounded-2xl sm:p-4"
	>
		<div class="mb-1.5 flex items-center justify-between">
			<span
				class="truncate text-[10px] font-bold tracking-wider text-amber-800 uppercase sm:text-xs"
				>Target BEP (Impas)</span
			>
			<div
				class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-amber-500 text-white shadow-xs shadow-amber-500/30 transition-transform group-hover:scale-105 sm:h-8 sm:w-8 sm:rounded-xl"
			>
				<Scale class="h-3.5 w-3.5 sm:h-4 sm:w-4" />
			</div>
		</div>
		<div
			class="flex items-baseline gap-1 truncate text-lg font-black tracking-tight text-amber-900 sm:text-2xl"
		>
			<span>{formatRupiah(bepDailyCups)}</span>
			<span class="text-[11px] font-bold text-amber-700">gelas/hari</span>
		</div>
		<p class="mt-0.5 truncate text-[10px] font-medium text-amber-800/70 sm:text-[11px]">
			Min. {formatRupiah(bepMonthlyCups)} gelas/bln
		</p>
	</div>

	<!-- Card 4: Target Penjualan Bulanan -->
	<div
		class="group relative overflow-hidden rounded-xl border border-slate-200/80 bg-white p-3 shadow-2xs transition-all hover:border-pink-200 hover:shadow-xs sm:rounded-2xl sm:p-4"
	>
		<div class="mb-1.5 flex items-center justify-between">
			<span
				class="truncate text-[10px] font-bold tracking-wider text-slate-500 uppercase sm:text-xs"
				>Target Jual</span
			>
			<div
				class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-700 ring-1 ring-slate-200/60 transition-transform group-hover:scale-105 sm:h-8 sm:w-8 sm:rounded-xl"
			>
				<Target class="h-3.5 w-3.5 sm:h-4 sm:w-4" />
			</div>
		</div>
		<div
			class="flex items-baseline gap-1 truncate text-lg font-black tracking-tight text-slate-900 sm:text-2xl"
		>
			<span>{formatRupiah(liveTargetPenjualan)}</span>
			<span class="text-[11px] font-bold text-slate-500">porsi/bln</span>
		</div>
		<p class="mt-0.5 truncate text-[10px] font-medium text-slate-400 sm:text-[11px]">
			Estimasi laku per bulan
		</p>
	</div>
</div>
