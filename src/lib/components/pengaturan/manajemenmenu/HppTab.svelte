<script lang="ts">
	import { fade } from 'svelte/transition';
	import Calculator from '@lucide/svelte/icons/calculator';
	import ReceiptText from '@lucide/svelte/icons/receipt-text';
	import type { Product, HppSettings } from '$lib/types/product';
	import HppSummaryCards from './HppSummaryCards.svelte';
	import HppCalculatorSection from './HppCalculatorSection.svelte';
	import HppOperasionalSection from './HppOperasionalSection.svelte';

	let {
		hppForm = $bindable(),
		hppSettings: _hppSettings,
		menus,
		getOverheadMonthly,
		getOverheadPerItem: _getOverheadPerItem,
		getProductRecipeCost,
		getProductHpp: _getProductHpp,
		getProductMargin,
		addHppExpenseItem,
		removeHppExpenseItem,
		saveHppSettings
	}: {
		hppForm: {
			rincian_biaya: Array<{ id: string; nama: string; nominal: string }>;
			sewa_bulanan: string;
			listrik_bulanan: string;
			air_bulanan: string;
			gaji_bulanan: string;
			lainnya_bulanan: string;
			target_item_bulanan: string;
		};
		hppSettings: HppSettings | null;
		menus: Product[];
		getOverheadMonthly: () => number;
		getOverheadPerItem: () => number;
		getProductRecipeCost: (productId: string | number, porsi?: 'reguler' | 'jumbo') => number;
		getProductHpp: (menu: Product, porsi?: 'reguler' | 'jumbo') => number;
		getProductMargin: (menu: Product, porsi?: 'reguler' | 'jumbo') => number;
		addHppExpenseItem: () => void;
		removeHppExpenseItem: (id: string) => void;
		saveHppSettings: (e?: Event) => void;
	} = $props();

	let activeHppSubTab: 'calculator' | 'operasional' = $state('calculator');
	let searchHppKeyword = $state('');
	let selectedPorsiView: 'all' | 'reguler' | 'jumbo' = $state('all');

	const recipeMenus = $derived(menus.filter((menu) => menu.lacak_bahan));

	const filteredHppMenus = $derived(
		recipeMenus.filter((menu) => {
			const matchKeyword =
				searchHppKeyword.trim() === '' ||
				menu.nama.toLowerCase().includes(searchHppKeyword.trim().toLowerCase());

			if (!matchKeyword) return false;
			if (selectedPorsiView === 'jumbo') {
				return Number(menu.harga_jumbo || 0) > 0;
			}
			return true;
		})
	);

	// Total Biaya Operasional dihitung langsung secara reaktif dari form rincian biaya
	const liveTotalOverhead = $derived.by(() => {
		if (hppForm?.rincian_biaya && hppForm.rincian_biaya.length > 0) {
			return hppForm.rincian_biaya.reduce((sum, item) => {
				const num = Number(String(item.nominal || 0).replace(/\./g, ''));
				return sum + (Number.isNaN(num) ? 0 : num);
			}, 0);
		}
		return Number(getOverheadMonthly() || 0);
	});

	const liveTargetPenjualan = $derived.by(() => {
		const target = Number(String(hppForm?.target_item_bulanan || 1000).replace(/\./g, ''));
		return Math.max(1, Number.isNaN(target) ? 1000 : target);
	});

	const liveOverheadPerItem = $derived(Math.round(liveTotalOverhead / liveTargetPenjualan));

	// BEP (Break-Even Point) Calculation
	const averageGrossMargin = $derived.by(() => {
		if (recipeMenus.length === 0) return 0;
		let totalMargin = 0;
		let count = 0;
		for (const menu of recipeMenus) {
			const margin = Number(getProductMargin(menu, 'reguler') || 0);
			totalMargin += margin;
			count++;
		}
		return count > 0 ? totalMargin / count : 0;
	});

	const bepMonthlyCups = $derived(
		averageGrossMargin > 0 && liveTotalOverhead > 0
			? Math.ceil(liveTotalOverhead / averageGrossMargin)
			: 0
	);

	const bepDailyCups = $derived(bepMonthlyCups > 0 ? Math.ceil(bepMonthlyCups / 30) : 0);
</script>

<div
	in:fade={{ duration: 150 }}
	class="mx-auto flex min-h-0 w-full max-w-5xl flex-1 flex-col overflow-y-auto px-4 pb-24 md:px-6"
>
	<HppSummaryCards
		{liveTotalOverhead}
		{liveOverheadPerItem}
		{bepDailyCups}
		{bepMonthlyCups}
		{liveTargetPenjualan}
	/>

	<!-- Sub-tab Navigation Switcher -->
	<div
		class="mb-5 flex flex-col items-start gap-3 border-b border-slate-200/80 pb-4 sm:flex-row sm:items-center sm:justify-between"
	>
		<div
			class="grid w-full grid-cols-2 rounded-full border border-slate-200/80 bg-slate-100/90 p-1 shadow-2xs sm:w-auto sm:min-w-[420px]"
		>
			<button
				type="button"
				class="flex cursor-pointer items-center justify-center gap-2 rounded-full px-4 py-2 text-xs font-bold transition-all duration-150 active:scale-95 sm:text-sm {activeHppSubTab ===
				'calculator'
					? 'bg-white text-pink-600 shadow-xs ring-1 ring-slate-200/60'
					: 'text-slate-600 hover:text-slate-900'}"
				onclick={() => (activeHppSubTab = 'calculator')}
			>
				<Calculator class="h-4 w-4" />
				<span>Kalkulator HPP & Margin</span>
			</button>
			<button
				type="button"
				class="flex cursor-pointer items-center justify-center gap-2 rounded-full px-4 py-2 text-xs font-bold transition-all duration-150 active:scale-95 sm:text-sm {activeHppSubTab ===
				'operasional'
					? 'bg-white text-pink-600 shadow-xs ring-1 ring-slate-200/60'
					: 'text-slate-600 hover:text-slate-900'}"
				onclick={() => (activeHppSubTab = 'operasional')}
			>
				<ReceiptText class="h-4 w-4" />
				<span>Biaya Operasional & Target</span>
			</button>
		</div>
	</div>

	{#if activeHppSubTab === 'calculator'}
		<HppCalculatorSection
			bind:searchHppKeyword
			bind:selectedPorsiView
			{filteredHppMenus}
			{liveOverheadPerItem}
			{getProductRecipeCost}
		/>
	{:else if activeHppSubTab === 'operasional'}
		<HppOperasionalSection
			bind:hppForm
			{liveTotalOverhead}
			{liveTargetPenjualan}
			{liveOverheadPerItem}
			{addHppExpenseItem}
			{removeHppExpenseItem}
			{saveHppSettings}
		/>
	{/if}
</div>
