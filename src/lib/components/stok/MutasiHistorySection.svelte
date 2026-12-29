<script lang="ts">
	import { slide } from 'svelte/transition';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import History from '@lucide/svelte/icons/history';
	import { formatQuantity } from '$lib/utils/unitConversion';
	import type { StokState } from '$lib/stores/stokState.svelte';

	let { s }: { s: StokState } = $props();
</script>

<!-- Riwayat Mutasi Terakhir (Mini Section - Max 10 items, scrollable for 3 visible) -->
<div class="rounded-2xl border border-slate-100 bg-slate-50/70 p-3.5">
	<button
		type="button"
		onclick={() => (s.showHistorySection = !s.showHistorySection)}
		class="flex w-full cursor-pointer items-center justify-between text-left text-xs font-black text-slate-700 transition-colors hover:text-pink-600"
	>
		<span class="flex items-center gap-2">
			<History class="h-4 w-4 text-slate-400" />
			Riwayat {s.mutasiType === 'tambah' ? 'Kulakan / Masuk' : 'Koreksi / Buang'} ({s
				.filteredMutations.length})
		</span>
		<ChevronDown
			class="h-4 w-4 text-slate-400 transition-transform {s.showHistorySection ? 'rotate-180' : ''}"
		/>
	</button>

	{#if s.showHistorySection}
		<div class="mt-3 border-t border-slate-200/60 pt-2.5" in:slide={{ duration: 180 }}>
			{#if s.isLoadingMutasiHistory}
				<p class="py-2 text-center text-xs text-slate-400">Memuat riwayat...</p>
			{:else if s.filteredMutations.length === 0}
				<p class="py-2 text-center text-xs text-slate-400">
					Belum ada riwayat {s.mutasiType === 'tambah' ? 'kulakan manual' : 'koreksi/buang'} untuk bahan
					ini.
				</p>
			{:else if s.selectedBahanForMutasi}
				<div class="no-scrollbar flex max-h-[195px] flex-col gap-2 overflow-y-auto pr-1">
					{#each s.filteredMutations as preset (preset.key)}
						<button
							type="button"
							onclick={() => s.applyMutationFromHistory(preset)}
							title="Klik untuk mengisi form dengan data ini"
							class="group flex w-full cursor-pointer items-center justify-between rounded-2xl border border-slate-100 bg-white p-3.5 text-left text-xs shadow-2xs transition-all hover:border-pink-300 hover:bg-pink-50/60 active:scale-[0.98] sm:text-sm"
						>
							<div class="min-w-0 flex-1 pr-3">
								<p
									class="truncate font-bold text-slate-900 transition-colors group-hover:text-pink-700"
								>
									{preset.catatan}
								</p>
								{#if preset.latest_created_at}
									<p class="mt-0.5 text-xs text-slate-400">
										{new Date(preset.latest_created_at).toLocaleDateString('id-ID', {
											day: 'numeric',
											month: 'short',
											hour: '2-digit',
											minute: '2-digit'
										})}
									</p>
								{/if}
							</div>
							<span
								class="shrink-0 rounded-xl px-3.5 py-1.5 text-xs font-black sm:text-sm {preset.delta_jumlah >
								0
									? 'bg-emerald-50 text-emerald-700'
									: 'bg-rose-50 text-rose-700'}"
							>
								{preset.delta_jumlah > 0 ? '+' : ''}{formatQuantity(Math.abs(preset.delta_jumlah))}
								{s.selectedBahanForMutasi.satuan}
							</span>
						</button>
					{/each}
				</div>
			{/if}
		</div>
	{/if}
</div>
