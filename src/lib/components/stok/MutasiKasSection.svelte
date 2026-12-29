<script lang="ts">
	import { slide } from 'svelte/transition';
	import Wallet from '@lucide/svelte/icons/wallet';
	import { formatRupiah, parseRupiah } from '$lib/utils/currency';
	import type { StokState } from '$lib/stores/stokState.svelte';

	let { s }: { s: StokState } = $props();
</script>

<!-- Finansial / Buku Kas Integration Toggle Card (Progressive Disclosure) -->
<div
	class="rounded-2xl border {s.recordKasTransaction
		? 'border-pink-300 bg-pink-50/50 shadow-xs ring-1 ring-pink-500/15'
		: 'border-slate-200/80 bg-slate-50/50'} p-4 transition-all"
>
	<div class="flex items-center justify-between gap-3">
		<div class="flex items-center gap-3">
			<div
				class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-colors {s.recordKasTransaction
					? 'bg-pink-600 text-white shadow-xs shadow-pink-600/30'
					: 'bg-slate-200 text-slate-600'}"
			>
				<Wallet class="h-4.5 w-4.5 stroke-[2.2]" />
			</div>
			<div>
				<span class="block text-xs font-black text-slate-800 sm:text-sm">
					{s.mutasiType === 'tambah'
						? 'Catat Pengeluaran Uang Kas?'
						: 'Catat Kerugian ke Buku Kas?'}
				</span>
				<p class="text-[11px] font-medium text-slate-500">
					{s.mutasiType === 'tambah'
						? 'Otomatis catat belanja kulakan ke Buku Kas & Laporan Keuangan'
						: 'Catat nilai nominal bahan terbuang/rusak sebagai beban'}
				</p>
			</div>
		</div>

		<!-- Switch Toggle (Default: OFF / 100% Opsional) -->
		<button
			type="button"
			role="switch"
			aria-label={s.mutasiType === 'tambah'
				? 'Catat pengeluaran uang kas'
				: 'Catat kerugian ke buku kas'}
			aria-checked={s.recordKasTransaction}
			onclick={() => {
				s.recordKasTransaction = !s.recordKasTransaction;
				if (s.recordKasTransaction && !s.kasNominal && s.selectedBahanForMutasi) {
					if (
						s.mutasiType === 'tambah' &&
						Number(s.selectedBahanForMutasi.biaya_beli_terakhir || 0) > 0
					) {
						s.kasNominal = formatRupiah(s.selectedBahanForMutasi.biaya_beli_terakhir);
					} else if (
						s.mutasiType === 'kurang' &&
						Number(s.selectedBahanForMutasi.biaya_per_satuan || 0) > 0 &&
						s.mutasiBaseAmount > 0
					) {
						s.kasNominal = formatRupiah(
							Math.round(s.mutasiBaseAmount * Number(s.selectedBahanForMutasi.biaya_per_satuan))
						);
					}
				}
			}}
			class="relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none {s.recordKasTransaction
				? 'bg-pink-600'
				: 'bg-slate-300'}"
		>
			<span
				class="pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-xs ring-0 transition duration-200 ease-in-out {s.recordKasTransaction
					? 'translate-x-5'
					: 'translate-x-0'}"
			></span>
		</button>
	</div>

	{#if s.recordKasTransaction}
		<div
			class="mt-4 flex flex-col gap-3.5 border-t border-pink-200/70 pt-3.5"
			in:slide={{ duration: 180 }}
		>
			<!-- Input Nominal Uang -->
			<div class="flex flex-col gap-1">
				<label for="kas-nominal" class="text-xs font-black tracking-wider text-slate-700 uppercase">
					Total Nominal Uang
				</label>
				<div class="relative flex items-center">
					<span class="pointer-events-none absolute left-4 text-sm font-black text-slate-400"
						>Rp</span
					>
					<input
						id="kas-nominal"
						type="text"
						inputmode="numeric"
						value={s.kasNominal}
						oninput={(e) => {
							const val = (e.target as HTMLInputElement).value;
							s.kasNominal = formatRupiah(parseRupiah(val));
						}}
						placeholder="0"
						class="w-full rounded-2xl border border-slate-200 bg-white py-2.5 pr-4 pl-11 text-base font-black text-slate-900 shadow-2xs transition-all focus:border-pink-500 focus:ring-4 focus:ring-pink-500/15 focus:outline-none"
					/>
				</div>
			</div>

			<!-- Metode Pembayaran & Kategori Akuntansi -->
			<div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
				<!-- Metode Pembayaran -->
				<div class="flex flex-col gap-1">
					<span class="text-[11px] font-black tracking-wider text-slate-700 uppercase"
						>Metode Bayar</span
					>
					<div class="grid grid-cols-2 gap-1.5 rounded-xl bg-slate-200/70 p-1">
						<button
							type="button"
							onclick={() => (s.kasPaymentMethod = 'tunai')}
							class="cursor-pointer rounded-lg py-1.5 text-xs font-black transition-all {s.kasPaymentMethod ===
							'tunai'
								? 'bg-white text-pink-700 shadow-xs'
								: 'text-slate-600 hover:text-slate-900'}"
						>
							Tunai (Laci)
						</button>
						<button
							type="button"
							onclick={() => (s.kasPaymentMethod = 'non-tunai')}
							class="cursor-pointer rounded-lg py-1.5 text-xs font-black transition-all {s.kasPaymentMethod ===
							'non-tunai'
								? 'bg-white text-pink-700 shadow-xs'
								: 'text-slate-600 hover:text-slate-900'}"
						>
							Non-Tunai
						</button>
					</div>
				</div>

				<!-- Kategori Biaya Buku Kas -->
				<div class="flex flex-col gap-1">
					<span class="text-[11px] font-black tracking-wider text-slate-700 uppercase"
						>Kategori Akuntansi</span
					>
					<div class="grid grid-cols-2 gap-1.5 rounded-xl bg-slate-200/70 p-1">
						<button
							type="button"
							onclick={() => (s.kasCategory = 'beban_usaha')}
							class="cursor-pointer rounded-lg py-1.5 text-xs font-black transition-all {s.kasCategory ===
							'beban_usaha'
								? 'bg-white text-pink-700 shadow-xs'
								: 'text-slate-600 hover:text-slate-900'}"
						>
							Beban Usaha
						</button>
						<button
							type="button"
							onclick={() => (s.kasCategory = 'lainnya')}
							class="cursor-pointer rounded-lg py-1.5 text-xs font-black transition-all {s.kasCategory ===
							'lainnya'
								? 'bg-white text-pink-700 shadow-xs'
								: 'text-slate-600 hover:text-slate-900'}"
						>
							Lainnya
						</button>
					</div>
				</div>
			</div>

			<!-- Live HPP Calculator Card (Khusus Tambah / Kulakan) -->
			{#if s.mutasiType === 'tambah' && parseRupiah(s.kasNominal) > 0 && s.mutasiBaseAmount > 0 && s.selectedBahanForMutasi}
				<div class="rounded-xl border border-emerald-200 bg-emerald-50/80 p-3 text-xs">
					<label class="flex cursor-pointer items-start gap-2.5">
						<input
							type="checkbox"
							bind:checked={s.updateHppWithPurchase}
							class="mt-0.5 h-4 w-4 rounded text-pink-600 focus:ring-pink-500"
						/>
						<div>
							<span class="font-extrabold text-emerald-950">Perbarui HPP Bahan Baku</span>
							<p class="mt-0.5 text-emerald-800">
								Biaya modal baru: <strong class="font-black"
									>Rp{formatRupiah(
										Math.round(parseRupiah(s.kasNominal) / s.mutasiBaseAmount)
									)}</strong
								>
								/ {s.selectedBahanForMutasi.satuan}
								<span class="text-emerald-700"
									>(sebelumnya: Rp{formatRupiah(
										s.selectedBahanForMutasi.biaya_per_satuan || 0
									)})</span
								>
							</p>
						</div>
					</label>
				</div>
			{/if}
		</div>
	{/if}
</div>
