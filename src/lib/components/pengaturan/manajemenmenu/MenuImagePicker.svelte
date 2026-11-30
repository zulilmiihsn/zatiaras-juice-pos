<script lang="ts">
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import type { createManajemenmenuState } from '$lib/stores/manajemenmenuState.svelte';

	let { s }: { s: ReturnType<typeof createManajemenmenuState> } = $props();
</script>

<div class="flex flex-col gap-2">
	<label for="menu-image-input" class="form-label">Gambar Menu</label>
	<div class="relative w-full">
		<button
			type="button"
			class="group relative w-full cursor-pointer"
			onclick={() => s.fileInputEl?.click()}
		>
			{#if s.menuForm.gambar}
				<div class="relative w-full overflow-hidden rounded-2xl border border-slate-200 shadow-xs">
					<img
						src={s.menuForm.gambar}
						alt="Preview Menu"
						class="aspect-square w-full object-cover"
					/>
					<div
						class="absolute inset-0 flex items-center justify-center bg-black/40 opacity-0 backdrop-blur-[2px] transition-all duration-200 group-hover:opacity-100"
					>
						<span
							class="rounded-xl bg-white/90 px-3.5 py-1.5 text-xs font-bold text-slate-900 shadow-sm"
						>
							Klik untuk Ubah Gambar
						</span>
					</div>
				</div>
			{:else}
				<div
					class="flex aspect-square w-full items-center justify-center rounded-2xl border-2 border-dashed border-slate-200 bg-slate-50/60 transition-all duration-200 group-hover:border-pink-300 group-hover:bg-pink-50/20"
				>
					<div class="flex flex-col items-center p-4 text-center">
						<div
							class="mb-2.5 flex h-12 w-12 items-center justify-center rounded-2xl bg-white text-slate-400 shadow-xs ring-1 ring-slate-200/80 transition-transform group-hover:scale-105 group-hover:text-pink-500"
						>
							<svg
								class="h-6 w-6"
								fill="none"
								stroke="currentColor"
								stroke-width="1.8"
								viewBox="0 0 24 24"
							>
								<path
									stroke-linecap="round"
									stroke-linejoin="round"
									d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"
								/>
							</svg>
						</div>
						<span class="text-xs font-bold text-slate-700 group-hover:text-pink-600">
							Klik untuk Upload Gambar
						</span>
						<p class="mt-1 text-[11px] font-medium text-slate-400">PNG, JPG, atau GIF (Max. 5MB)</p>
					</div>
				</div>
			{/if}
		</button>
		{#if s.menuForm.gambar}
			<!-- Tombol hapus: saudara (bukan anak) tombol upload agar tidak bersarang -->
			<button
				type="button"
				class="absolute top-2.5 right-2.5 z-10 flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-rose-500/90 text-white shadow-md backdrop-blur-xs transition-all hover:bg-rose-600 active:scale-90"
				aria-label="Hapus gambar"
				onclick={() => s.removeImage()}
			>
				<Trash2 class="h-4 w-4" />
			</button>
		{/if}
	</div>
	<input
		id="menu-image-input"
		type="file"
		accept="image/*"
		class="hidden"
		bind:this={s.fileInputEl}
		onchange={s.handleFileChange}
	/>
</div>
