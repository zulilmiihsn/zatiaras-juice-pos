<script lang="ts">
	import Package from '@lucide/svelte/icons/package';
	import type { createManajemenmenuState } from '$lib/stores/manajemenmenuState.svelte';

	let { s }: { s: ReturnType<typeof createManajemenmenuState> } = $props();
</script>

<div
	class="overflow-hidden rounded-2xl border transition-all duration-200 {s.menuForm.lacak_stok
		? 'border-pink-500/80 bg-pink-50/30 shadow-xs ring-2 ring-pink-500/20'
		: 'border-slate-200 bg-white hover:border-slate-300'}"
>
	<button
		type="button"
		class="flex w-full cursor-pointer items-center justify-between gap-3 p-3.5 text-left"
		aria-pressed={!!s.menuForm.lacak_stok}
		onclick={() => s.setTrackStock(!s.menuForm.lacak_stok)}
	>
		<span class="flex items-center gap-2.5">
			<span
				class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-colors {s
					.menuForm.lacak_stok
					? 'bg-pink-500 text-white shadow-xs shadow-pink-500/30'
					: 'bg-slate-100 text-slate-500'}"
			>
				<Package class="h-4.5 w-4.5 stroke-[2.2]" />
			</span>
			<span class="block">
				<span class="text-sm font-bold text-slate-900">Stok Barang Jadi</span>
				<span class="block text-xs text-slate-500">Potong langsung stok produk jadi.</span>
			</span>
		</span>

		<span
			class="relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out {s
				.menuForm.lacak_stok
				? 'bg-pink-600'
				: 'bg-slate-200'}"
		>
			<span
				class="pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out {s
					.menuForm.lacak_stok
					? 'translate-x-4'
					: 'translate-x-0'}"
			></span>
		</span>
	</button>

	{#if s.menuForm.lacak_stok}
		<div class="border-t border-pink-200/70 bg-white/90 p-4">
			<label for="menu-stok" class="block text-xs font-bold text-slate-700">
				Jumlah Stok Fisik Siap Jual
			</label>
			<div class="relative mt-1.5">
				<input
					type="number"
					id="menu-stok"
					min="0"
					step="1"
					class="w-full rounded-xl border border-slate-200 bg-slate-50/50 py-2.5 pr-14 pl-3.5 text-sm font-bold text-slate-900 transition-all focus:border-pink-500 focus:bg-white focus:ring-2 focus:ring-pink-500/20 focus:outline-none"
					bind:value={s.menuForm.stok}
					placeholder="0"
				/>
				<span class="absolute top-1/2 right-3.5 -translate-y-1/2 text-xs font-bold text-slate-400">
					pcs
				</span>
			</div>
		</div>
	{/if}
</div>
