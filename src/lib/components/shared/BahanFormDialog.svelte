<script lang="ts">
	import { previewBahanCost, type BahanForm } from '$lib/utils/bahanForm';
	import AppModal from '$lib/components/shared/AppModal.svelte';
	import Boxes from '@lucide/svelte/icons/boxes';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import X from '@lucide/svelte/icons/x';
	import {
		formatQuantityField,
		formatRupiah,
		handleQuantityInput,
		handleRupiahInput,
		parseQuantityInput
	} from '$lib/utils/currency';
	import { UNIT_CATEGORIES, formatQuantity } from '$lib/utils/unitConversion';
	import type { Ingredient } from '$lib/types/product';

	let {
		open,
		editId,
		editingBahan,
		bahanForm = $bindable(),
		availableCategoryOptions,
		variant = 'menu',
		titleId = variant === 'stok' ? 'stok-bahan-title' : 'bahan-modal-title',
		onClose,
		onSubmit
	}: {
		open: boolean;
		editId: string | number | null;
		editingBahan: Ingredient | null;
		bahanForm: BahanForm;
		availableCategoryOptions: string[];
		variant?: 'stok' | 'menu';
		titleId?: string;
		onClose: () => void;
		onSubmit: (e: SubmitEvent) => void;
	} = $props();

	const isStokVariant = $derived(variant === 'stok');
	const formId = $derived(isStokVariant ? 'stok-bahan-form' : 'bahan-form');
	const prefix = $derived(isStokVariant ? 'modal-bahan' : 'bahan');
	const namaId = $derived(isStokVariant ? 'modal-bahan-nama' : 'bahan-name');

	const fieldInputClass =
		'w-full rounded-xl border border-slate-200/90 bg-slate-50/60 px-4 py-3 text-sm font-bold text-slate-900 transition-all hover:border-pink-300 hover:bg-white focus:border-pink-500 focus:bg-white focus:ring-2 focus:ring-pink-500/20 focus:outline-none';
	const fieldSelectClass =
		'w-full cursor-pointer appearance-none rounded-xl border border-slate-200/90 bg-slate-50/60 py-3 pr-10 pl-4 text-sm font-semibold text-slate-900 transition-all hover:border-pink-300 hover:bg-white focus:border-pink-500 focus:bg-white focus:ring-2 focus:ring-pink-500/20 focus:outline-none';
	const labelClass = 'text-xs font-bold tracking-wider text-slate-700 uppercase';
	const yieldPresetClass =
		'cursor-pointer rounded-full bg-white px-2.5 py-1 text-[10px] font-bold text-slate-600 ring-1 ring-slate-200 transition-all hover:bg-pink-50 hover:text-pink-600 hover:ring-pink-300 active:scale-95';

	const submitLabel = $derived(
		isStokVariant
			? editId
				? 'Simpan Perubahan'
				: 'Tambah Bahan'
			: editId
				? 'Update Bahan'
				: 'Simpan Bahan'
	);

	function selectUnitCategory(cat: (typeof UNIT_CATEGORIES)[number]) {
		bahanForm.tipe_satuan = cat.value;
		bahanForm.satuan = cat.defaultBase;
		if (cat.value === 'berat') bahanForm.satuan_beli = 'kg';
		else if (cat.value === 'cairan') bahanForm.satuan_beli = 'liter';
		else if (cat.value === 'kemasan') bahanForm.satuan_beli = 'pack';
		else bahanForm.satuan_beli = 'buah';
	}
</script>

<AppModal
	{open}
	labelledby={titleId}
	size="sm"
	align="center"
	panelClass={isStokVariant
		? 'border border-pink-100/90 bg-white ring-1 ring-pink-500/10'
		: 'bg-white'}
	{onClose}
>
	{#if isStokVariant}
		<div
			class="flex shrink-0 items-center justify-between border-b border-pink-100/80 bg-gradient-to-r from-pink-50/90 via-rose-50/80 to-pink-50/90 px-6 py-4.5"
		>
			<div class="flex items-center gap-3.5">
				<div
					class="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-tr from-pink-600 to-rose-500 text-white shadow-sm shadow-pink-500/25"
				>
					<Boxes class="h-5 w-5 stroke-[2.2]" />
				</div>
				<div>
					<h2 id={titleId} class="text-lg font-black tracking-tight text-slate-900">
						{editId ? 'Edit Bahan Baku' : 'Tambah Bahan Baku'}
					</h2>
					<p class="text-xs font-medium text-slate-500 sm:text-sm">
						{editId
							? 'Perbarui data stok & kalkulator modal'
							: 'Daftarkan bahan baku & takaran saji baru'}
					</p>
				</div>
			</div>
			<button
				type="button"
				class="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-pink-100/70 hover:text-slate-700 active:scale-95"
				onclick={onClose}
				aria-label="Tutup modal"
			>
				<X class="h-4 w-4 stroke-[2.2]" />
			</button>
		</div>
	{:else}
		<div
			class="flex shrink-0 items-center justify-between border-b border-slate-100 bg-white px-6 py-4"
		>
			<div>
				<h2 id={titleId} class="text-lg font-black tracking-tight text-slate-900">
					{editId ? 'Edit Bahan Baku' : 'Tambah Bahan Baku'}
				</h2>
				<p class="text-xs font-medium text-slate-500">
					Kelola master bahan baku dan biaya pembelian
				</p>
			</div>
			<button
				type="button"
				class="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-pink-50 text-pink-500 transition-all hover:bg-pink-100 hover:text-pink-700 active:scale-90"
				onclick={onClose}
				aria-label="Tutup modal"
			>
				<X class="h-4 w-4" />
			</button>
		</div>
	{/if}

	<form
		id={formId}
		class="flex flex-1 flex-col gap-4 overflow-y-auto p-6"
		onsubmit={onSubmit}
		autocomplete="off"
	>
		<!-- Nama Bahan -->
		<div class="flex flex-col gap-1.5">
			<label for={namaId} class={labelClass}>Nama Bahan</label>
			<input
				id={namaId}
				type="text"
				class={fieldInputClass}
				bind:value={bahanForm.nama}
				required
				placeholder="Contoh: Alpukat Mentega, Gula Pasir, Cup 16oz"
			/>
		</div>

		<!-- Tipe Satuan / Sifat Bahan -->
		<div class="flex flex-col gap-1.5">
			<span class={labelClass}>Tipe Takaran / Sifat Bahan</span>
			<div class="grid grid-cols-2 gap-2 sm:grid-cols-4">
				{#each UNIT_CATEGORIES as cat (cat.value)}
					<button
						type="button"
						class="flex cursor-pointer flex-col items-center justify-center rounded-xl border p-2.5 text-center transition-all {bahanForm.tipe_satuan ===
						cat.value
							? 'border-pink-500 bg-pink-50/80 font-bold text-pink-700 shadow-xs ring-2 ring-pink-500/20'
							: 'border-slate-200/80 bg-slate-50/40 text-slate-600 hover:border-pink-200 hover:bg-white'}"
						onclick={() => selectUnitCategory(cat)}
					>
						<span class="text-xs font-bold capitalize">{cat.value}</span>
						<span class="mt-0.5 text-[10px] font-medium text-slate-400">({cat.defaultBase})</span>
					</button>
				{/each}
			</div>
		</div>

		<!-- Kategori Bahan -->
		<div class="flex flex-col gap-1.5">
			<label for="{prefix}-kategori" class={labelClass}>Kategori Bahan</label>
			<div class="flex flex-col gap-2">
				<div class="relative">
					<select
						id="{prefix}-kategori"
						class={fieldSelectClass}
						bind:value={bahanForm.kategoriSelect}
					>
						{#each availableCategoryOptions as cat (cat)}
							<option value={cat}>{cat}</option>
						{/each}
						<option value="__new__">+ Buat Kategori Baru...</option>
					</select>
					<ChevronDown
						class="pointer-events-none absolute top-1/2 right-3.5 h-4.5 w-4.5 -translate-y-1/2 text-slate-400"
					/>
				</div>
				{#if bahanForm.kategoriSelect === '__new__'}
					<input
						id="{prefix}-custom-kategori"
						type="text"
						aria-label="Nama kategori bahan baru"
						class="w-full rounded-xl border border-pink-300 bg-pink-50/50 px-4 py-2.5 text-sm font-semibold text-slate-900 transition-all focus:bg-white focus:ring-2 focus:ring-pink-500 focus:outline-none"
						bind:value={bahanForm.customKategori}
						placeholder="Ketik kategori baru (contoh: Kemasan, Buah Segar)"
						required
					/>
				{/if}
			</div>
		</div>

		<!-- Satuan Dasar & Stok Siap Pakai -->
		<div class="grid grid-cols-2 gap-3">
			<div class="flex flex-col gap-1.5">
				<label for="{prefix}-satuan" class={labelClass}>Satuan Simpan</label>
				<div class="relative">
					<select id="{prefix}-satuan" class={fieldSelectClass} bind:value={bahanForm.satuan}>
						{#if bahanForm.tipe_satuan === 'cairan'}
							<option value="ml">Mililiter (ml)</option>
							<option value="liter">Liter (L)</option>
							<option value="cup">Cup (200ml)</option>
						{:else if bahanForm.tipe_satuan === 'berat'}
							<option value="gram">Gram (g)</option>
							<option value="kg">Kilogram (kg)</option>
							<option value="ons">Ons (100g)</option>
						{:else if bahanForm.tipe_satuan === 'kemasan'}
							<option value="pcs">Pcs / Lembar</option>
							<option value="pack">Pack / Bungkus</option>
						{:else}
							<option value="buah">Buah</option>
							<option value="porsi">Porsi</option>
							<option value="pcs">Pcs</option>
							<option value="biji">Biji</option>
						{/if}
					</select>
					<ChevronDown
						class="pointer-events-none absolute top-1/2 right-3.5 h-4.5 w-4.5 -translate-y-1/2 text-slate-400"
					/>
				</div>
			</div>
			<div class="flex flex-col gap-1.5">
				<label for="{prefix}-stok" class={labelClass}>Stok Siap Pakai</label>
				<input
					id="{prefix}-stok"
					type="text"
					class={fieldInputClass}
					bind:value={bahanForm.stok_saat_ini}
					oninput={handleQuantityInput(bahanForm, 'stok_saat_ini')}
					onblur={() => formatQuantityField(bahanForm, 'stok_saat_ini')}
					placeholder="0"
				/>
			</div>
		</div>

		{#if bahanForm.tipe_satuan === 'kemasan'}
			<div class="flex flex-col gap-1.5">
				<label for="{prefix}-isi-kemasan" class={labelClass}>1 Pack/Bungkus Isi Berapa Pcs?</label>
				<input
					id="{prefix}-isi-kemasan"
					type="text"
					class={fieldInputClass}
					bind:value={bahanForm.isi_per_kemasan}
					oninput={handleQuantityInput(bahanForm, 'isi_per_kemasan')}
					onblur={() => formatQuantityField(bahanForm, 'isi_per_kemasan')}
					placeholder="Contoh: 50"
				/>
			</div>
		{/if}

		<!-- Batas Peringatan Habis -->
		<div class="flex flex-col gap-1.5">
			<label for="{prefix}-ambang" class={labelClass}
				>Batas Peringatan Habis ({bahanForm.satuan})</label
			>
			<input
				id="{prefix}-ambang"
				type="text"
				class={fieldInputClass}
				bind:value={bahanForm.ambang_stok}
				oninput={handleQuantityInput(bahanForm, 'ambang_stok')}
				onblur={() => formatQuantityField(bahanForm, 'ambang_stok')}
				placeholder={isStokVariant ? 'Contoh: 5' : '0'}
			/>
			{#if isStokVariant}
				<p class="text-xs text-slate-400">
					Jika stok di bawah angka ini, muncul status peringatan stok.
				</p>
			{/if}
		</div>

		<!-- Pembelian / Kulakan Grosir -->
		<div class="rounded-2xl border border-slate-200/80 bg-slate-50/60 p-3.5">
			<div class="mb-2 text-xs font-extrabold tracking-wider text-slate-800 uppercase">
				Kalkulator Kulakan / Pembelian Grosir
			</div>
			<div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
				<div class="flex flex-col gap-1.5">
					<label for="{prefix}-beli-qty" class="text-[11px] font-bold text-slate-600"
						>Jumlah Beli</label
					>
					<div class="flex gap-2">
						<input
							id="{prefix}-beli-qty"
							type="text"
							class="w-full rounded-xl border border-slate-200/90 bg-white px-3.5 py-2.5 text-sm font-bold text-slate-900 transition-all hover:border-pink-300 focus:border-pink-500 focus:ring-2 focus:ring-pink-500/20 focus:outline-none"
							bind:value={bahanForm.jumlah_beli_terakhir}
							oninput={handleQuantityInput(bahanForm, 'jumlah_beli_terakhir')}
							onblur={() => formatQuantityField(bahanForm, 'jumlah_beli_terakhir')}
							placeholder="1"
						/>
						<div class="relative w-28">
							<select
								id="{prefix}-satuan-beli"
								aria-label="Satuan pembelian"
								class="w-full cursor-pointer appearance-none rounded-xl border border-slate-200/90 bg-white py-2.5 pr-7 pl-2.5 text-xs font-semibold text-slate-800 transition-all hover:border-pink-300 focus:border-pink-500 focus:ring-2 focus:ring-pink-500/20 focus:outline-none"
								bind:value={bahanForm.satuan_beli}
							>
								{#if bahanForm.tipe_satuan === 'berat'}
									<option value="kg">kg</option>
									<option value="gram">gram</option>
									<option value="ons">ons</option>
								{:else if bahanForm.tipe_satuan === 'cairan'}
									<option value="liter">Liter</option>
									<option value="ml">ml</option>
								{:else if bahanForm.tipe_satuan === 'kemasan'}
									<option value="pack">Pack / bks</option>
									<option value="slop">Slop</option>
									<option value="dus">Dus</option>
									<option value="pcs">pcs</option>
								{:else}
									<option value="buah">buah</option>
									<option value="porsi">porsi</option>
									<option value="biji">biji</option>
								{/if}
							</select>
							<ChevronDown
								class="pointer-events-none absolute top-1/2 right-2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
							/>
						</div>
					</div>
				</div>

				<div class="flex flex-col gap-1.5">
					<label for="{prefix}-beli-cost" class="text-[11px] font-bold text-slate-600"
						>Total Harga Beli</label
					>
					<div class="relative">
						<span
							class="absolute top-1/2 left-3.5 -translate-y-1/2 text-xs font-bold text-slate-400"
							>Rp</span
						>
						<input
							id="{prefix}-beli-cost"
							type="text"
							class="w-full rounded-xl border border-slate-200/90 bg-white py-2.5 pr-4 pl-10 text-sm font-bold text-slate-900 transition-all hover:border-pink-300 focus:border-pink-500 focus:ring-2 focus:ring-pink-500/20 focus:outline-none"
							bind:value={bahanForm.biaya_beli_terakhir}
							oninput={handleRupiahInput(bahanForm, 'biaya_beli_terakhir')}
							placeholder={isStokVariant ? '35.000' : '18.000'}
						/>
					</div>
				</div>
			</div>

			<!-- Hitung Susut Kulit/Biji -->
			{#if bahanForm.tipe_satuan === 'berat' || bahanForm.tipe_satuan === 'unit'}
				<div class="mt-3 flex flex-col gap-2 border-t border-slate-200/60 pt-3">
					<div class="flex items-center justify-between">
						<label
							class="flex cursor-pointer items-center gap-2 text-xs font-bold text-slate-700 select-none"
						>
							<input
								type="checkbox"
								class="h-4 w-4 rounded border-slate-300 text-pink-600 focus:ring-pink-500/20"
								checked={Number(bahanForm.yield_persen || 100) < 100}
								onchange={(e) => {
									bahanForm.yield_persen = e.currentTarget.checked ? '70' : '100';
								}}
							/>
							<span>Hitung Susut Kulit/Biji (Khusus Buah Utuh)</span>
						</label>
						{#if Number(bahanForm.yield_persen || 100) < 100}
							<span class="text-xs font-black text-pink-600">{bahanForm.yield_persen}% Bersih</span>
						{/if}
					</div>

					{#if Number(bahanForm.yield_persen || 100) < 100}
						<div class="flex flex-col gap-2 pt-1">
							<div class="relative">
								<input
									id="{prefix}-yield"
									type="number"
									min="1"
									max="100"
									aria-label="Persentase daging bersih"
									class="w-full rounded-xl border border-slate-200/90 bg-white px-3.5 py-2 text-sm font-bold text-slate-900 transition-all hover:border-pink-300 focus:border-pink-500 focus:ring-2 focus:ring-pink-500/20 focus:outline-none"
									bind:value={bahanForm.yield_persen}
									placeholder="70"
								/>
								<span
									class="pointer-events-none absolute top-1/2 right-3.5 -translate-y-1/2 text-xs font-bold text-slate-400"
									>% Daging Bersih</span
								>
							</div>
							<div class="flex flex-wrap items-center gap-1.5 pt-0.5">
								<span class="text-[10px] font-semibold text-slate-400">Pilihan Cepat:</span>
								<button
									type="button"
									class={yieldPresetClass}
									onclick={() => (bahanForm.yield_persen = '70')}
								>
									Alpukat/Mangga (70%)
								</button>
								<button
									type="button"
									class={yieldPresetClass}
									onclick={() => (bahanForm.yield_persen = '45')}
								>
									Nanas (45%)
								</button>
								<button
									type="button"
									class={yieldPresetClass}
									onclick={() => (bahanForm.yield_persen = '50')}
								>
									Jeruk (50%)
								</button>
							</div>
						</div>
					{/if}
				</div>
			{/if}

			{#if parseQuantityInput(bahanForm.jumlah_beli_terakhir) > 0}
				{@const preview = previewBahanCost(bahanForm, editingBahan) ?? {
					baseQty: 0,
					netQty: 0,
					yieldPercent: 100,
					unitCost: 0
				}}
				{@const isFruitYield = preview.yieldPercent < 100}
				<div
					class="mt-3 rounded-xl border border-pink-100 bg-pink-50/80 p-2.5 text-xs text-slate-700"
				>
					<div class="flex flex-wrap items-center justify-between gap-1 font-bold">
						<span class="text-slate-600">
							{#if isFruitYield}
								Daging Bersih: <span class="text-slate-900"
									>{formatQuantity(preview.netQty)} {bahanForm.satuan}</span
								>
								<span class="text-[10px] font-normal text-slate-400">
									(dari {formatQuantity(preview.baseQty)} {bahanForm.satuan} utuh)</span
								>
							{:else}
								Total: <span class="text-slate-900"
									>{formatQuantity(preview.baseQty)} {bahanForm.satuan}</span
								>
							{/if}
						</span>
						<span class="text-pink-700">
							Modal: Rp {formatRupiah(Math.round(preview.unitCost))} / {bahanForm.satuan}
						</span>
					</div>
				</div>
			{/if}
		</div>
	</form>

	<!-- Fixed Action Buttons -->
	{#if isStokVariant}
		<div class="flex shrink-0 gap-3 border-t border-slate-100 bg-white p-4 sm:p-5">
			<button
				type="button"
				class="flex-1 cursor-pointer rounded-2xl bg-slate-100 py-3.5 text-sm font-black text-slate-700 transition-colors hover:bg-slate-200 active:scale-95"
				onclick={onClose}
			>
				Batal
			</button>
			<button
				type="submit"
				form={formId}
				class="flex-2 cursor-pointer rounded-2xl bg-gradient-to-r from-pink-600 via-pink-500 to-rose-500 py-3.5 text-sm font-black text-white shadow-lg shadow-pink-500/25 transition-all hover:opacity-95 active:scale-[0.98]"
			>
				{submitLabel}
			</button>
		</div>
	{:else}
		<div class="flex shrink-0 gap-3 border-t border-slate-100 bg-white p-5">
			<button
				type="submit"
				form={formId}
				class="flex-1 cursor-pointer rounded-full bg-gradient-to-r from-pink-600 via-pink-500 to-rose-500 py-3 text-xs font-bold text-white shadow-md shadow-pink-500/25 transition-all hover:opacity-95 active:scale-95"
			>
				{submitLabel}
			</button>
			<button
				type="button"
				class="flex-1 cursor-pointer rounded-full border border-slate-200/90 bg-white py-3 text-xs font-bold text-slate-700 transition-all hover:bg-slate-50 active:scale-95"
				onclick={onClose}
			>
				Batal
			</button>
		</div>
	{/if}
</AppModal>
