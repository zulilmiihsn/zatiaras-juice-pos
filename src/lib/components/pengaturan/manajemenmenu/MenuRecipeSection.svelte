<script lang="ts">
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import Plus from '@lucide/svelte/icons/plus';
	import UtensilsCrossed from '@lucide/svelte/icons/utensils-crossed';
	import { formatRupiah } from '$lib/utils/currency';
	import { getCompatibleUnits, formatQuantity } from '$lib/utils/unitConversion';
	import type { createManajemenmenuState } from '$lib/stores/manajemenmenuState.svelte';

	let { s }: { s: ReturnType<typeof createManajemenmenuState> } = $props();

	const currentPorsiRecipes = $derived(
		s.recipeItems.filter((r) => (r.porsi || 'reguler') === s.activeRecipePorsi)
	);

	const totalCurrentRecipeCost = $derived(
		currentPorsiRecipes.reduce((sum, item) => {
			const ingredient = s.bahanList.find((b) => b.id === item.bahan_id);
			const unitCost = Number(ingredient?.biaya_per_satuan || 0);
			const baseQty = Number(item.jumlah_dasar_per_item ?? item.jumlah_per_item ?? 0);
			return sum + unitCost * baseQty;
		}, 0)
	);

	const selectedDraftBahan = $derived(
		s.bahanList.find((b) => String(b.id) === String(s.recipeDraft.bahan_id))
	);

	const draftCompatibleUnits = $derived(
		selectedDraftBahan ? getCompatibleUnits(selectedDraftBahan.satuan) : []
	);
</script>

<div
	class="overflow-hidden rounded-2xl border transition-all duration-200 {s.menuForm.lacak_bahan
		? 'border-pink-500/80 bg-pink-50/30 shadow-xs ring-2 ring-pink-500/20'
		: 'border-slate-200 bg-white hover:border-slate-300'}"
>
	<button
		type="button"
		class="flex w-full cursor-pointer items-center justify-between gap-3 p-3.5 text-left"
		aria-pressed={!!s.menuForm.lacak_bahan}
		onclick={() => s.setTrackIngredients(!s.menuForm.lacak_bahan)}
	>
		<span class="flex items-center gap-2.5">
			<span
				class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-colors {s
					.menuForm.lacak_bahan
					? 'bg-pink-500 text-white shadow-xs shadow-pink-500/30'
					: 'bg-slate-100 text-slate-500'}"
			>
				<UtensilsCrossed class="h-4.5 w-4.5 stroke-[2.2]" />
			</span>
			<span class="block">
				<span class="text-sm font-bold text-slate-900">Resep Bahan Baku</span>
				<span class="block text-xs text-slate-500">Otomatis potong stok bahan baku.</span>
			</span>
		</span>

		<span
			class="relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out {s
				.menuForm.lacak_bahan
				? 'bg-pink-600'
				: 'bg-slate-200'}"
		>
			<span
				class="pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out {s
					.menuForm.lacak_bahan
					? 'translate-x-4'
					: 'translate-x-0'}"
			></span>
		</span>
	</button>

	{#if s.menuForm.lacak_bahan}
		<div class="border-t border-pink-200/70 bg-white/90 p-4">
			<div class="mb-3.5 grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1">
				<button
					type="button"
					class="flex cursor-pointer items-center justify-center gap-2 rounded-lg py-2 text-xs font-semibold transition-colors duration-150 {s.activeRecipePorsi ===
					'reguler'
						? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-900/5'
						: 'text-slate-500 hover:text-slate-800'}"
					onclick={() => (s.activeRecipePorsi = 'reguler')}
				>
					<span>Resep Reguler</span>
					<span
						class="rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium transition-colors {s.activeRecipePorsi ===
						'reguler'
							? 'bg-slate-100 text-slate-700'
							: 'bg-slate-200/70 text-slate-500'}"
					>
						{s.recipeItems.filter((r) => (r.porsi || 'reguler') === 'reguler').length}
					</span>
				</button>
				<button
					type="button"
					class="flex cursor-pointer items-center justify-center gap-2 rounded-lg py-2 text-xs font-semibold transition-colors duration-150 {s.activeRecipePorsi ===
					'jumbo'
						? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-900/5'
						: 'text-slate-500 hover:text-slate-800'}"
					onclick={() => (s.activeRecipePorsi = 'jumbo')}
				>
					<span>Resep Jumbo</span>
					<span
						class="rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium transition-colors {s.activeRecipePorsi ===
						'jumbo'
							? 'bg-slate-100 text-slate-700'
							: 'bg-slate-200/70 text-slate-500'}"
					>
						{s.recipeItems.filter((r) => (r.porsi || 'reguler') === 'jumbo').length}
					</span>
				</button>
			</div>

			<div class="mb-3 flex flex-wrap items-center justify-between gap-2">
				<div class="flex items-center gap-2">
					<span class="text-xs font-extrabold tracking-wider text-slate-800 uppercase">
						Komposisi {s.activeRecipePorsi === 'jumbo' ? 'Jumbo' : 'Reguler'}
					</span>
					<span
						class="inline-flex shrink-0 items-center rounded-full bg-pink-100 px-2.5 py-0.5 text-[10px] font-extrabold whitespace-nowrap text-pink-700"
					>
						{currentPorsiRecipes.length} bahan
					</span>
				</div>

				{#if currentPorsiRecipes.length > 0}
					<div class="shrink-0 text-xs font-bold whitespace-nowrap text-slate-500">
						Modal Bahan: <span class="font-extrabold text-pink-700"
							>Rp {formatRupiah(Math.round(totalCurrentRecipeCost))}</span
						>
					</div>
				{/if}
			</div>

			<div
				class="mb-3 flex flex-col gap-2 rounded-2xl border border-slate-200/80 bg-slate-50/80 p-3"
			>
				<div class="relative w-full">
					<select
						aria-label="Pilih bahan baku resep"
						class="w-full cursor-pointer appearance-none rounded-xl border border-slate-200/90 bg-white py-2.5 pr-9 pl-3 text-xs font-bold text-slate-800 transition-all hover:border-pink-300 focus:border-pink-500 focus:ring-2 focus:ring-pink-500/20 focus:outline-none"
						bind:value={s.recipeDraft.bahan_id}
						onchange={() => {
							const found = s.bahanList.find(
								(b) => String(b.id) === String(s.recipeDraft.bahan_id)
							);
							if (found) {
								s.recipeDraft.satuan_resep = found.satuan;
							}
						}}
					>
						<option value="">-- Pilih Bahan Baku --</option>
						{#each s.bahanList as bahan (bahan.id)}
							<option value={bahan.id}>
								{bahan.nama} ({bahan.satuan}) {bahan.kategori ? `• ${bahan.kategori}` : ''}
							</option>
						{/each}
					</select>
					<ChevronDown
						class="pointer-events-none absolute top-1/2 right-3 h-4 w-4 -translate-y-1/2 text-slate-400"
					/>
				</div>

				<div class="grid grid-cols-2 gap-2 sm:grid-cols-12">
					<div class="col-span-1 sm:col-span-4">
						<input
							type="number"
							min="0"
							step="0.01"
							aria-label="Takaran bahan resep"
							class="w-full rounded-xl border border-slate-200/90 bg-white px-3 py-2.5 text-xs font-bold text-slate-800 placeholder:font-normal placeholder:text-slate-400 focus:border-pink-500 focus:ring-2 focus:ring-pink-500/20 focus:outline-none"
							bind:value={s.recipeDraft.jumlah_per_item}
							placeholder="Takaran"
						/>
					</div>

					<div class="relative col-span-1 sm:col-span-4">
						<select
							aria-label="Satuan takaran resep"
							class="w-full cursor-pointer appearance-none rounded-xl border border-slate-200/90 bg-white py-2.5 pr-7 pl-2.5 text-xs font-bold text-slate-800 transition-all hover:border-pink-300 focus:border-pink-500 focus:ring-2 focus:ring-pink-500/20 focus:outline-none"
							bind:value={s.recipeDraft.satuan_resep}
						>
							{#if draftCompatibleUnits.length > 0}
								{#each draftCompatibleUnits as unit (unit.value)}
									<option value={unit.value}>{unit.label}</option>
								{/each}
							{:else}
								<option value={selectedDraftBahan?.satuan || 'gram'}>
									{selectedDraftBahan?.satuan || 'Satuan'}
								</option>
							{/if}
						</select>
						<ChevronDown
							class="pointer-events-none absolute top-1/2 right-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
						/>
					</div>

					<button
						type="button"
						class="col-span-2 flex cursor-pointer items-center justify-center gap-1.5 rounded-full bg-gradient-to-r from-pink-600 via-pink-500 to-rose-500 px-4 py-2.5 text-xs font-bold text-white shadow-xs shadow-pink-500/20 transition-all hover:opacity-95 active:scale-[0.98] sm:col-span-4"
						onclick={s.addRecipeItem}
					>
						<Plus class="h-4 w-4 stroke-[2.5]" />
						<span>Tambah Bahan</span>
					</button>
				</div>
			</div>

			{#if currentPorsiRecipes.length === 0}
				<div
					class="rounded-xl border border-dashed border-slate-200 bg-slate-50/50 py-3 text-center text-xs text-slate-400"
				>
					Belum ada bahan untuk resep {s.activeRecipePorsi}. Pilih bahan dan masukkan takaran di
					atas.
				</div>
			{:else}
				<div class="flex flex-col gap-1.5">
					{#each currentPorsiRecipes as recipe (recipe.bahan_id + ':' + (recipe.porsi || 'reguler'))}
						{const ing = $derived(s.bahanList.find((b) => b.id === recipe.bahan_id))}
						{const baseQty = $derived(
							Number(recipe.jumlah_dasar_per_item ?? recipe.jumlah_per_item ?? 0)
						)}
						{const cost = $derived(Number(ing?.biaya_per_satuan || 0) * baseQty)}
						<div
							class="flex items-center justify-between gap-2.5 rounded-xl border border-slate-200/70 bg-white p-3 text-xs shadow-2xs transition-all hover:border-pink-200"
						>
							<div class="min-w-0 flex-1">
								<div class="flex flex-wrap items-center gap-1.5">
									<span class="truncate font-black text-slate-900">
										{s.getBahanName(recipe.bahan_id)}
									</span>
									{#if ing?.kategori && ing.kategori.toLowerCase() !== 'kategori'}
										<span
											class="rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] font-extrabold text-slate-600"
										>
											{ing.kategori}
										</span>
									{/if}
								</div>
								<div
									class="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] font-medium text-slate-500"
								>
									<span>
										Takaran: <span class="font-bold text-slate-800"
											>{recipe.jumlah_per_item} {recipe.satuan_resep || ing?.satuan || ''}</span
										>
									</span>
									{#if recipe.satuan_resep && recipe.satuan_resep !== ing?.satuan}
										<span class="text-slate-400">
											(setara {formatQuantity(baseQty)}
											{ing?.satuan})
										</span>
									{/if}
									{#if cost > 0}
										<span class="text-slate-300">•</span>
										<span class="font-semibold text-pink-700"
											>Modal: Rp {formatRupiah(Math.round(cost))}</span
										>
									{/if}
								</div>
							</div>

							<button
								type="button"
								class="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-slate-50 text-slate-400 ring-1 ring-slate-200/60 transition-all hover:bg-rose-50 hover:text-rose-600 hover:ring-rose-200 active:scale-90"
								onclick={() => s.removeRecipeItem(recipe.bahan_id, s.activeRecipePorsi)}
								aria-label="Hapus bahan dari resep"
							>
								<Trash2 class="h-4 w-4" />
							</button>
						</div>
					{/each}
				</div>
			{/if}
		</div>
	{/if}
</div>
