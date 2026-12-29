<script lang="ts">
	import { fade } from 'svelte/transition';
	import Target from '@lucide/svelte/icons/target';
	import Plus from '@lucide/svelte/icons/plus';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import Info from '@lucide/svelte/icons/info';
	import Save from '@lucide/svelte/icons/save';
	import { formatRupiah, handleRupiahInput } from '$lib/utils/currency';

	export type HppFormModel = {
		rincian_biaya: Array<{ id: string; nama: string; nominal: string }>;
		sewa_bulanan: string;
		listrik_bulanan: string;
		air_bulanan: string;
		gaji_bulanan: string;
		lainnya_bulanan: string;
		target_item_bulanan: string;
	};

	let {
		hppForm = $bindable(),
		liveTotalOverhead,
		liveTargetPenjualan,
		liveOverheadPerItem,
		addHppExpenseItem,
		removeHppExpenseItem,
		saveHppSettings
	}: {
		hppForm: HppFormModel;
		liveTotalOverhead: number;
		liveTargetPenjualan: number;
		liveOverheadPerItem: number;
		addHppExpenseItem: () => void;
		removeHppExpenseItem: (id: string) => void;
		saveHppSettings: (e?: Event) => void;
	} = $props();
</script>

<!-- Sub-tab 2: Biaya Operasional & Target Penjualan -->
<div in:fade={{ duration: 120 }} class="grid gap-6 lg:grid-cols-12 lg:items-start">
	<!-- Left Form: Rincian Pos Biaya (span 7) -->
	<div class="flex flex-col gap-5 lg:col-span-7">
		<form
			class="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-xs sm:p-6"
			onsubmit={saveHppSettings}
		>
			<div
				class="mb-5 flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4"
			>
				<div>
					<h2 class="text-base font-black tracking-tight text-slate-900 sm:text-lg">
						Pengeluaran Operasional Kios
					</h2>
					<p class="mt-0.5 text-xs text-slate-500 sm:text-sm">
						Daftar pos biaya rutin bulanan kios (Sewa, Listrik, Air, Gaji, dll).
					</p>
				</div>
				<button
					type="button"
					class="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-pink-200 bg-pink-50/80 px-4 py-2 text-xs font-bold text-pink-700 shadow-2xs transition-all hover:border-pink-300 hover:bg-pink-100 active:scale-95 sm:text-sm"
					onclick={addHppExpenseItem}
				>
					<Plus class="h-4 w-4 stroke-[2.5]" />
					<span>Tambah Pos</span>
				</button>
			</div>

			<!-- Dynamic Expenses List -->
			<div class="flex flex-col gap-3">
				{#each hppForm.rincian_biaya as item (item.id)}
					<div
						class="group flex flex-col items-stretch gap-2.5 rounded-2xl border border-slate-200/80 bg-slate-50/50 p-3 transition-all hover:border-pink-200 hover:bg-white hover:shadow-2xs sm:flex-row sm:items-center sm:p-3.5"
					>
						<!-- Nama Pos Biaya Input -->
						<div class="min-w-0 flex-1">
							<input
								type="text"
								aria-label="Nama pos biaya"
								class="w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-xs font-bold text-slate-800 transition-all placeholder:font-medium placeholder:text-slate-400 focus:border-pink-500 focus:ring-2 focus:ring-pink-500/20 focus:outline-none sm:text-sm"
								placeholder="Nama biaya (mis: Sewa, Listrik...)"
								bind:value={item.nama}
							/>
						</div>

						<!-- Nominal & Tombol Hapus Row -->
						<div class="flex items-center gap-2">
							<div class="relative flex-1 sm:w-44">
								<span
									class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-xs font-bold text-slate-400 sm:text-sm"
									>Rp</span
								>
								<input
									type="text"
									aria-label="Nominal pos biaya"
									class="w-full rounded-xl border border-slate-200 bg-white py-2.5 pr-3 pl-9 text-right text-xs font-extrabold text-slate-900 transition-all placeholder:font-medium placeholder:text-slate-400 focus:border-pink-500 focus:ring-2 focus:ring-pink-500/20 focus:outline-none sm:text-sm"
									placeholder="0"
									bind:value={item.nominal}
									oninput={handleRupiahInput(item, 'nominal')}
								/>
							</div>

							<!-- Tombol Hapus Pos Biaya -->
							<button
								type="button"
								class="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full border border-slate-200/80 bg-white text-slate-400 shadow-2xs transition-all hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600 active:scale-95"
								onclick={() => removeHppExpenseItem(item.id)}
								aria-label="Hapus pos biaya"
								title="Hapus pos biaya ini"
							>
								<Trash2 class="h-4 w-4" />
							</button>
						</div>
					</div>
				{/each}

				{#if hppForm.rincian_biaya.length === 0}
					<div
						class="rounded-2xl border border-dashed border-slate-200 py-10 text-center text-xs text-slate-400 sm:text-sm"
					>
						Belum ada pos biaya operasional. Klik tombol "Tambah Pos" di atas.
					</div>
				{/if}

				<div
					class="mt-2 flex items-center justify-between rounded-2xl border border-slate-200/80 bg-slate-100/80 p-4"
				>
					<span class="text-xs font-bold text-slate-700 sm:text-sm">Total Pos Biaya Bulanan</span>
					<span class="text-base font-black text-slate-900 sm:text-lg">
						Rp {formatRupiah(Math.round(liveTotalOverhead))}
					</span>
				</div>
			</div>
		</form>
	</div>

	<!-- Right Column: Target Penjualan & Simpan Settings (span 5) -->
	<div class="flex flex-col gap-5 lg:col-span-5">
		<form
			class="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-xs sm:p-6"
			onsubmit={saveHppSettings}
		>
			<div class="mb-5 border-b border-slate-100 pb-4">
				<h2 class="text-base font-black tracking-tight text-slate-900 sm:text-lg">
					Target Penjualan & Alokasi
				</h2>
				<p class="mt-0.5 text-xs text-slate-500 sm:text-sm">
					Target porsi per bulan untuk membagi rata beban operasional kios.
				</p>
			</div>

			<div class="flex flex-col gap-4">
				<!-- Target Penjualan Input -->
				<div class="flex flex-col gap-2">
					<label
						for="hpp-target-item-bulanan"
						class="flex items-center gap-1.5 text-xs font-bold tracking-wider text-slate-700 uppercase sm:text-sm"
					>
						<Target class="h-4 w-4 text-slate-400" />
						Target Penjualan (Porsi/Bulan)
					</label>
					<div class="relative">
						<input
							id="hpp-target-item-bulanan"
							class="w-full rounded-2xl border border-slate-200/90 bg-slate-50/60 px-4 py-3 text-base font-bold text-slate-900 transition-all hover:border-pink-300 focus:border-pink-500 focus:bg-white focus:ring-2 focus:ring-pink-500/20 focus:outline-none"
							type="text"
							placeholder="1.000"
							bind:value={hppForm.target_item_bulanan}
							oninput={handleRupiahInput(hppForm, 'target_item_bulanan')}
						/>
						<span
							class="pointer-events-none absolute top-1/2 right-4 -translate-y-1/2 text-xs font-bold text-slate-400 sm:text-sm"
						>
							porsi
						</span>
					</div>
				</div>

				<!-- Simulasi Box Beban per Gelas -->
				<div class="rounded-2xl border border-pink-100 bg-pink-50/50 p-4">
					<div class="flex items-center justify-between">
						<span class="text-xs font-bold text-pink-900 sm:text-sm">Alokasi Beban per Porsi</span>
						<span class="text-base font-black text-pink-600 sm:text-lg">
							Rp {formatRupiah(Math.round(liveOverheadPerItem))}
						</span>
					</div>
					<p class="mt-1.5 text-xs leading-relaxed text-pink-700/80">
						Didapat dari: Rp {formatRupiah(Math.round(liveTotalOverhead))} ÷ {formatRupiah(
							liveTargetPenjualan
						)} porsi.
					</p>
				</div>

				<!-- Info Box -->
				<div
					class="flex items-start gap-2.5 rounded-2xl border border-slate-100 bg-slate-50/70 p-3.5 text-xs text-slate-500"
				>
					<Info class="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
					<p class="leading-relaxed">
						Beban per porsi ini otomatis ditambahkan ke seluruh kalkulasi HPP produk resep di tab
						Kalkulator HPP.
					</p>
				</div>

				<!-- Tombol Simpan -->
				<button
					type="submit"
					class="flex cursor-pointer items-center justify-center gap-2 rounded-full bg-gradient-to-r from-pink-600 via-pink-500 to-rose-500 py-3.5 text-sm font-bold text-white shadow-md shadow-pink-500/25 transition-all hover:opacity-95 active:scale-[0.98]"
				>
					<Save class="h-4 w-4" />
					<span>Simpan Pengaturan HPP</span>
				</button>
			</div>
		</form>
	</div>
</div>
