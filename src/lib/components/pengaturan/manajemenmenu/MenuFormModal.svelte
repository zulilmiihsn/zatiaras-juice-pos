<script lang="ts">
	import AppModal from '$lib/components/shared/AppModal.svelte';
	import X from '@lucide/svelte/icons/x';
	import Pizza from '@lucide/svelte/icons/pizza';
	import CupIcon from '$lib/components/icons/CupIcon.svelte';
	import MenuImagePicker from '$lib/components/pengaturan/manajemenmenu/MenuImagePicker.svelte';
	import MenuRecipeSection from '$lib/components/pengaturan/manajemenmenu/MenuRecipeSection.svelte';
	import MenuStockSection from '$lib/components/pengaturan/manajemenmenu/MenuStockSection.svelte';
	import type { createManajemenmenuState } from '$lib/stores/manajemenmenuState.svelte';

	let { s }: { s: ReturnType<typeof createManajemenmenuState> } = $props();
</script>

<!-- Modal tambah/edit menu -->
<AppModal
	open={s.showMenuForm}
	label={s.editMenuId ? 'Edit Menu' : 'Tambah Menu Baru'}
	size="md"
	align="center"
	panelClass="bg-white"
	onClose={s.closeMenuForm}
>
	<!-- Header -->
	<div
		class="flex shrink-0 items-center justify-between border-b border-slate-100 bg-white px-6 py-4"
	>
		<div>
			<h2 class="text-lg font-black tracking-tight text-slate-900">
				{s.editMenuId ? 'Edit Menu' : 'Tambah Menu Baru'}
			</h2>
			<p class="text-xs font-medium text-slate-500">
				{s.editMenuId ? 'Perbarui informasi dan resep produk' : 'Lengkapi detail produk menu baru'}
			</p>
		</div>
		<button type="button" class="btn-icon-pink" onclick={s.closeMenuForm} aria-label="Tutup modal">
			<X class="h-4 w-4" />
		</button>
	</div>

	<!-- Scrollable Form Content -->
	<form
		id="menu-form"
		inert={s.isSavingMenu || Boolean(s.menuSaveBlock)}
		class="flex flex-1 flex-col gap-5 overflow-y-auto p-6"
		onsubmit={(e) => {
			e.preventDefault();
			s.saveMenu(e);
		}}
		autocomplete="off"
	>
		<MenuImagePicker {s} />

		<!-- Nama Menu -->
		<div class="flex flex-col gap-1.5">
			<label for="menu-name" class="form-label">Nama Menu</label>
			<input
				type="text"
				id="menu-name"
				class="form-input"
				bind:value={s.menuForm.nama}
				required
				placeholder="Contoh: Es Teh Manis"
			/>
		</div>

		<!-- Harga Reguler & Harga Jumbo -->
		<div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
			<div class="flex flex-col gap-1.5">
				<label for="menu-harga" class="form-label">Harga Reguler</label>
				<div class="relative">
					<span class="absolute top-1/2 left-3.5 -translate-y-1/2 text-xs font-bold text-slate-400"
						>Rp</span
					>
					<input
						type="text"
						id="menu-harga"
						class="form-input pl-10 font-bold"
						bind:value={s.menuForm.harga}
						oninput={s.handleRupiahInput(s.menuForm, 'harga')}
						required
						placeholder="0"
					/>
				</div>
			</div>

			<div class="flex flex-col gap-1.5">
				<label for="menu-harga-jumbo" class="form-label">
					Harga Jumbo <span class="text-[11px] font-normal text-slate-400 lowercase"
						>(opsional)</span
					>
				</label>
				<div class="relative">
					<span class="absolute top-1/2 left-3.5 -translate-y-1/2 text-xs font-bold text-slate-400"
						>Rp</span
					>
					<input
						type="text"
						id="menu-harga-jumbo"
						class="form-input pl-10 font-bold"
						bind:value={s.menuForm.harga_jumbo}
						oninput={s.handleRupiahInput(s.menuForm, 'harga_jumbo')}
						placeholder="Sama jika kosong"
					/>
				</div>
			</div>
		</div>

		<!-- Opsi Metode Pelacakan Stok -->
		<div
			class="flex flex-col gap-3 rounded-[24px] border border-slate-200/80 bg-slate-50/60 p-4.5 shadow-xs"
		>
			<div>
				<span class="form-label"> Metode Pengurangan Stok </span>
				<p class="mt-0.5 text-xs text-slate-500">
					Pilih bagaimana stok produk ini dikelola saat terjadi transaksi di kasir.
				</p>
			</div>

			<div class="flex flex-col gap-3">
				<MenuRecipeSection {s} />
				<MenuStockSection {s} />
			</div>
		</div>

		<!-- Tipe Menu -->
		<div class="flex flex-col gap-1.5">
			<span class="form-label">Tipe Menu</span>
			<div class="flex gap-2.5">
				<button
					type="button"
					class="flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-full border py-2.5 text-xs font-bold transition-all duration-150 active:scale-95 {s
						.menuForm.tipe === 'minuman'
						? 'border-pink-300 bg-pink-50/80 text-pink-700 shadow-xs ring-2 ring-pink-500/20'
						: 'border-slate-200/80 bg-white text-slate-600 hover:border-pink-200 hover:bg-slate-50'}"
					onclick={() => s.setMenuType('minuman')}
				>
					<CupIcon class="h-4 w-4" strokeWidth={2.2} />
					<span>Minuman</span>
				</button>
				<button
					type="button"
					class="flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-full border py-2.5 text-xs font-bold transition-all duration-150 active:scale-95 {s
						.menuForm.tipe === 'makanan'
						? 'border-pink-300 bg-pink-50/80 text-pink-700 shadow-xs ring-2 ring-pink-500/20'
						: 'border-slate-200/80 bg-white text-slate-600 hover:border-pink-200 hover:bg-slate-50'}"
					onclick={() => s.setMenuType('makanan')}
				>
					<Pizza class="h-4 w-4 stroke-[2.2]" />
					<span>Makanan</span>
				</button>
			</div>
		</div>

		<!-- Kategori -->
		<div class="flex flex-col gap-1.5">
			<span class="form-label">Kategori</span>
			<div class="scrollbar-hide flex gap-1.5 overflow-x-auto pb-1">
				{#each s.kategoriList as kat (kat.id)}
					<button
						type="button"
						class="shrink-0 cursor-pointer rounded-full border px-4 py-2 text-xs font-bold transition-all duration-150 active:scale-95 {s
							.menuForm.kategori_id === kat.id
							? 'border-pink-300 bg-pink-50/80 text-pink-700 shadow-xs ring-2 ring-pink-500/20'
							: 'border-slate-200/80 bg-white text-slate-600 hover:border-pink-200 hover:bg-slate-50'}"
						onclick={() => s.setMenuKategori(s.menuForm.kategori_id === kat.id ? null : kat.id)}
					>
						{kat.nama}
					</button>
				{/each}
			</div>
		</div>

		<!-- Tambahan -->
		<div class="flex flex-col gap-1.5">
			<span class="form-label">Tambahan (Opsional)</span>
			<div class="grid grid-cols-2 gap-2">
				{#each s.ekstraList as ekstra (ekstra.id)}
					<button
						type="button"
						class="cursor-pointer rounded-xl border p-2.5 text-left transition-all active:scale-[0.98] {s.menuForm.ekstra_ids.includes(
							ekstra.id
						)
							? 'border-pink-500 bg-pink-50/70 shadow-xs ring-2 ring-pink-500/20'
							: 'border-slate-200/80 bg-white hover:border-pink-200 hover:bg-slate-50'}"
						onclick={() => s.toggleEkstra(ekstra.id)}
					>
						<div class="truncate text-xs font-bold text-slate-800">{ekstra.nama}</div>
						<div class="mt-0.5 text-[11px] font-bold text-pink-600">
							+Rp {s.formatRupiah(ekstra.harga)}
						</div>
					</button>
				{/each}
			</div>
		</div>
	</form>
	{#if s.menuSaveBlock}
		<div class="px-5 py-2 text-sm font-medium text-slate-700" role="status">
			{s.menuSaveBlock}
			{#if s.recipePending}
				<button
					class="ml-1 font-bold underline transition-transform ease-out active:scale-[0.98]"
					type="button"
					onclick={s.confirmRecipeSync}
					disabled={s.isSavingMenu}>Periksa sinkronisasi</button
				>
			{/if}
		</div>
	{/if}

	<!-- Fixed Action Buttons -->
	<div class="flex shrink-0 gap-3 border-t border-slate-100 bg-white p-5">
		<button
			type="submit"
			form="menu-form"
			disabled={s.isSavingMenu || Boolean(s.menuSaveBlock)}
			class="flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-full bg-gradient-to-r from-pink-600 via-pink-500 to-rose-500 py-3 text-xs font-bold text-white shadow-md shadow-pink-500/25 transition-all hover:opacity-95 active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
		>
			{#if s.isSavingMenu}
				<svg
					class="h-4 w-4 animate-spin text-white"
					xmlns="http://www.w3.org/2000/svg"
					fill="none"
					viewBox="0 0 24 24"
				>
					<circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"
					></circle>
					<path
						class="opacity-75"
						fill="currentColor"
						d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
					></path>
				</svg>
				<span>Menyimpan...</span>
			{:else}
				<span>{s.editMenuId ? 'Update Menu' : 'Simpan Menu'}</span>
			{/if}
		</button>
		<button
			type="button"
			disabled={s.isSavingMenu}
			class="flex-1 cursor-pointer rounded-full border border-slate-200/90 bg-white py-3 text-xs font-bold text-slate-700 transition-all hover:bg-slate-50 active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
			onclick={s.closeMenuForm}
		>
			Batal
		</button>
	</div>
</AppModal>
