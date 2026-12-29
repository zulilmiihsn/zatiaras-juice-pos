<script lang="ts">
	import Calculator from '@lucide/svelte/icons/calculator';
	import type { createTaxSettingsState } from '$lib/stores/taxSettingsState.svelte';
	import { formatRupiah, parseRupiah } from '$lib/utils/currency';

	type TaxSettingsState = ReturnType<typeof createTaxSettingsState>;

	let {
		taxState,
		rawSimOmzet = $bindable('10.000.000'),
		rawSimPengeluaran = $bindable('4.000.000')
	}: {
		taxState: TaxSettingsState;
		rawSimOmzet: string;
		rawSimPengeluaran: string;
	} = $props();

	let simOmzet = $derived(parseRupiah(rawSimOmzet));
	let simPengeluaran = $derived(parseRupiah(rawSimPengeluaran));
	let simLabaKotor = $derived(Math.max(0, simOmzet - simPengeluaran));
	let simResult = $derived(taxState.compute(simOmzet, simLabaKotor));

	function handleOmzetInput(e: Event) {
		const target = e.target as HTMLInputElement;
		const num = parseRupiah(target.value);
		rawSimOmzet = num > 0 ? formatRupiah(num) : '';
	}

	function handlePengeluaranInput(e: Event) {
		const target = e.target as HTMLInputElement;
		const num = parseRupiah(target.value);
		rawSimPengeluaran = num > 0 ? formatRupiah(num) : '';
	}
</script>

<!-- 3. Widget Simulasi Laba Rugi & Dampak Pajak (High Contrast & Big Inputs) -->
<div class="soft-float-card flex flex-col gap-4 p-5 sm:p-6">
	<div class="flex items-center gap-3">
		<div
			class="flex h-10 w-10 items-center justify-center rounded-2xl bg-pink-50 text-pink-600 shadow-2xs"
		>
			<Calculator size={20} class="stroke-[2.2]" />
		</div>
		<div>
			<h3 class="text-sm font-black text-slate-900 sm:text-base">Simulasi Live Dampak Pajak</h3>
			<p class="text-xs font-medium text-slate-500">
				Perkiraan laba kotor, potongan pajak & laba bersih toko
			</p>
		</div>
	</div>

	<!-- Two Big Formatted Currency Inputs -->
	<div class="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
		<!-- Simulasi Omzet -->
		<div>
			<label for="sim-omzet" class="mb-1.5 block text-xs font-bold text-slate-700">
				Simulasi Omzet Penjualan
			</label>
			<div
				class="relative flex items-center rounded-2xl border border-slate-300 bg-white shadow-2xs transition-all focus-within:border-pink-500 focus-within:ring-3 focus-within:ring-pink-500/15"
			>
				<span class="pointer-events-none pl-3.5 text-xs font-black text-slate-400">Rp</span>
				<input
					id="sim-omzet"
					type="text"
					inputmode="numeric"
					value={rawSimOmzet}
					oninput={handleOmzetInput}
					placeholder="0"
					class="w-full rounded-2xl bg-transparent py-2.5 pr-3.5 pl-1.5 text-sm font-black text-slate-900 focus:outline-none sm:text-base"
				/>
			</div>
		</div>

		<!-- Simulasi Biaya & Bahan -->
		<div>
			<label for="sim-pengeluaran" class="mb-1.5 block text-xs font-bold text-slate-700">
				Simulasi Biaya & Bahan Baku
			</label>
			<div
				class="relative flex items-center rounded-2xl border border-slate-300 bg-white shadow-2xs transition-all focus-within:border-pink-500 focus-within:ring-3 focus-within:ring-pink-500/15"
			>
				<span class="pointer-events-none pl-3.5 text-xs font-black text-slate-400">Rp</span>
				<input
					id="sim-pengeluaran"
					type="text"
					inputmode="numeric"
					value={rawSimPengeluaran}
					oninput={handlePengeluaranInput}
					placeholder="0"
					class="w-full rounded-2xl bg-transparent py-2.5 pr-3.5 pl-1.5 text-sm font-black text-slate-900 focus:outline-none sm:text-base"
				/>
			</div>
		</div>
	</div>

	<!-- Ringkasan Hasil Simulasi (Large Typography & Clean Dividers) -->
	<div
		class="mt-1 flex flex-col gap-2.5 rounded-2xl border border-slate-200/90 bg-slate-50/90 p-4 sm:p-5"
	>
		<!-- Laba Kotor -->
		<div class="flex items-center justify-between">
			<span class="text-xs font-bold text-slate-600 sm:text-sm">Laba (Rugi) Kotor:</span>
			<span class="text-sm font-extrabold text-slate-900 sm:text-base"
				>Rp {formatRupiah(simLabaKotor)}</span
			>
		</div>

		{#if simResult.breakdowns.length > 0}
			<!-- Active Tax Breakdown Lines -->
			<div class="my-0.5 flex flex-col gap-2 border-t border-slate-200/70 pt-2.5">
				{#each simResult.breakdowns as b, i (`${b.nama}-${i}`)}
					<div class="flex items-center justify-between text-xs sm:text-sm">
						<span class="font-medium text-slate-500">↳ {b.nama} ({b.persentase}%):</span>
						<span class="font-bold text-rose-600">- Rp {formatRupiah(b.nominalPajak)}</span>
					</div>
				{/each}
			</div>

			<!-- Total Pajak -->
			<div
				class="flex items-center justify-between border-t border-slate-200/80 pt-2 text-xs font-bold text-rose-600 sm:text-sm"
			>
				<span>Total Estimasi Pajak:</span>
				<span class="text-sm font-black sm:text-base"
					>- Rp {formatRupiah(simResult.totalPajak)}</span
				>
			</div>
		{:else}
			<div class="my-0.5 text-xs text-slate-400 italic">Tidak ada pajak aktif yang dikenakan</div>
		{/if}

		<!-- Laba Bersih Highlight -->
		<div
			class="flex items-center justify-between border-t border-slate-200/90 pt-3 text-sm font-black text-pink-600 sm:text-base"
		>
			<span>Estimasi Laba Bersih:</span>
			<span class="text-lg font-black tracking-tight sm:text-xl"
				>Rp {formatRupiah(simResult.labaBersih)}</span
			>
		</div>
	</div>
</div>
