<script lang="ts">
	import DropdownSheet from '$lib/components/shared/DropdownSheet.svelte';
	import type { createCatatState } from '$lib/stores/catatState.svelte';
	import Wallet from '@lucide/svelte/icons/wallet';

	type CatatState = ReturnType<typeof createCatatState>;

	let { s }: { s: CatatState } = $props();
</script>

<!-- Left Column: Form (md:col-span-7) -->
<div class="md:col-span-7">
	<div
		class="glass-card rounded-[24px] border border-white/50 bg-white/80 p-5 shadow-xl backdrop-blur-lg md:p-7"
	>
		<div class="mb-4 hidden items-center justify-between border-b border-slate-100 pb-3.5 md:flex">
			<div>
				<span class="text-[11px] font-bold tracking-wider text-slate-400 uppercase">
					Formulir Transaksi
				</span>
				<div class="text-base font-extrabold text-slate-900">
					{s.mode === 'pemasukan' ? 'Catat Pemasukan Kas' : 'Catat Pengeluaran Kas'}
				</div>
			</div>
			<span
				class="rounded-full px-3 py-1 text-xs font-bold {s.mode === 'pemasukan'
					? 'border border-pink-200 bg-pink-50 text-pink-700'
					: 'border border-rose-200 bg-rose-50 text-rose-700'}"
			>
				{s.mode === 'pemasukan' ? '+ Kas Masuk' : '- Kas Keluar'}
			</span>
		</div>

		<form
			class="flex flex-col gap-4 md:gap-4.5"
			onsubmit={s.handleSubmit}
			autocomplete="off"
			id="catat-form"
		>
			<!-- Tanggal & Waktu -->
			<div class="flex flex-col gap-3 sm:flex-row sm:gap-3">
				<div class="flex-1">
					<label
						class="mb-1 block text-[11px] font-extrabold tracking-wider text-slate-500 uppercase"
						for="tanggal-input">Tanggal</label
					>
					<input
						id="tanggal-input"
						type="date"
						class="w-full rounded-2xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm font-bold text-slate-800 shadow-xs transition-all outline-none focus:border-pink-500 focus:ring-4 focus:ring-pink-500/10 md:py-3"
						bind:value={s.date}
						min="2020-01-01"
						max="2100-12-31"
						required
					/>
				</div>
				<div class="flex-1">
					<label
						class="mb-1 block text-[11px] font-extrabold tracking-wider text-slate-500 uppercase"
						for="waktu-input">Waktu</label
					>
					<input
						id="waktu-input"
						type="time"
						class="w-full rounded-2xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm font-bold text-slate-800 shadow-xs transition-all outline-none focus:border-pink-500 focus:ring-4 focus:ring-pink-500/10 md:py-3"
						bind:value={s.time}
						required
					/>
				</div>
			</div>

			<!-- Nominal Input & Preset Quick Pills -->
			<div>
				<label
					class="mb-1 block text-[11px] font-extrabold tracking-wider text-slate-500 uppercase"
					for="nominal-input">Nominal (Rp)</label
				>
				<input
					id="nominal-input"
					type="text"
					inputmode="numeric"
					class="w-full rounded-2xl border border-slate-200 bg-white px-4 py-3 text-2xl font-black text-slate-900 shadow-xs transition-all outline-none placeholder:text-slate-300 focus:border-pink-500 focus:ring-4 focus:ring-pink-500/10 md:py-3.5 md:text-3xl"
					value={s.nominal}
					oninput={s.handleNominalInput}
					required
					placeholder="Masukkan nominal"
					autocomplete="off"
				/>
				<div class="mt-2.5 grid w-full grid-cols-3 gap-1.5 md:gap-2">
					<button type="button" class="btn-chip-nominal" onclick={s.handleSetTemplateNominal(5000)}
						>+ Rp 5.000</button
					>
					<button type="button" class="btn-chip-nominal" onclick={s.handleSetTemplateNominal(10000)}
						>+ Rp 10.000</button
					>
					<button type="button" class="btn-chip-nominal" onclick={s.handleSetTemplateNominal(20000)}
						>+ Rp 20.000</button
					>
					<button type="button" class="btn-chip-nominal" onclick={s.handleSetTemplateNominal(50000)}
						>+ Rp 50.000</button
					>
					<button
						type="button"
						class="btn-chip-nominal"
						onclick={s.handleSetTemplateNominal(100000)}>+ Rp 100.000</button
					>
					<button
						type="button"
						class="btn-chip-nominal"
						onclick={s.handleSetTemplateNominal(200000)}>+ Rp 200.000</button
					>
				</div>
			</div>

			<!-- Jenis Transaksi -->
			<div>
				<label
					class="mb-1 block text-[11px] font-extrabold tracking-wider text-slate-500 uppercase"
					for="jenis-dropdown">Jenis {s.mode === 'pemasukan' ? 'Pemasukan' : 'Pengeluaran'}</label
				>
				<button
					id="jenis-dropdown"
					type="button"
					class="flex h-11 w-full cursor-pointer items-center justify-between rounded-2xl border border-slate-200 bg-white px-4 text-sm font-bold text-slate-800 shadow-xs transition-all outline-none hover:border-pink-300 active:scale-[0.99] md:h-12"
					onclick={() => (s.showDropdown = true)}
					onkeydown={(e) => e.key === 'Enter' && (s.showDropdown = true)}
				>
					<span>{s.getJenisLabel(s.jenis)}</span>
					<svg
						class="h-4 w-4 text-slate-400"
						fill="none"
						stroke="currentColor"
						stroke-width="2"
						viewBox="0 0 24 24"
					>
						<path stroke-linecap="round" stroke-linejoin="round" d="M19 9l-7 7-7-7" />
					</svg>
				</button>
				<DropdownSheet
					open={s.showDropdown}
					value={s.jenis}
					options={s.mode === 'pemasukan' ? s.jenisPemasukan : s.jenisPengeluaran}
					onClose={() => (s.showDropdown = false)}
					onSelect={(value) => {
						s.jenis = value;
						s.showDropdown = false;
					}}
				/>
			</div>

			{#if s.jenis === 'lainnya'}
				<div>
					<label
						class="mb-1 block text-[11px] font-extrabold tracking-wider text-slate-500 uppercase"
						for="nama-jenis-input">Nama Jenis</label
					>
					<input
						id="nama-jenis-input"
						type="text"
						class="w-full rounded-2xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-bold text-slate-800 shadow-xs transition-all outline-none focus:border-pink-500 focus:ring-4 focus:ring-pink-500/10 md:py-3"
						bind:value={s.namaJenis}
						required
						placeholder="Masukkan nama jenis"
					/>
				</div>
			{/if}

			<!-- Nama / Keterangan Transaksi -->
			<div>
				<label
					class="mb-1 block text-[11px] font-extrabold tracking-wider text-slate-500 uppercase"
					for="nama-input"
					>Keterangan / Nama {s.mode === 'pemasukan' ? 'Pemasukan' : 'Pengeluaran'}</label
				>
				<input
					id="nama-input"
					type="text"
					class="w-full rounded-2xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-bold text-slate-800 shadow-xs transition-all outline-none focus:border-pink-500 focus:ring-4 focus:ring-pink-500/10 md:py-3"
					bind:value={s.nama}
					placeholder="Contoh: Pembelian Es Batu / Gula"
					required
				/>
			</div>

			<!-- Toggle Laci Kasir -->
			<div>
				<label
					class="mb-1.5 block text-xs font-bold tracking-wider text-slate-700 uppercase"
					for="laci-kasir-toggle">Aliran Laci Kasir</label
				>
				<div
					class="flex items-center justify-between rounded-2xl border border-slate-200/80 bg-slate-50/70 p-3.5 md:p-4"
				>
					<div class="flex items-center gap-3 md:gap-4">
						<div
							class="flex h-9 w-9 items-center justify-center rounded-full md:h-10 md:w-10 {s.paymentMethod ===
							'tunai'
								? 'bg-emerald-500 text-white'
								: 'bg-slate-300 text-slate-600'}"
						>
							<Wallet class="h-4.5 w-4.5 stroke-[2.2] md:h-5 md:w-5" />
						</div>
						<div>
							<div class="text-sm font-bold text-slate-800 md:text-base">
								Uang {s.mode === 'pemasukan' ? 'Masuk ke' : 'Keluar dari'} Laci Kasir
							</div>
							<div class="text-xs text-slate-500 md:text-sm">
								{s.paymentMethod === 'tunai'
									? s.mode === 'pemasukan'
										? 'Ya, uang tunai fisik masuk laci'
										: 'Ya, diambil dari uang tunai laci'
									: s.mode === 'pemasukan'
										? 'Tidak (Non-tunai / transfer bank)'
										: 'Tidak (Non-tunai / transfer bank)'}
							</div>
						</div>
					</div>
					<button
						id="laci-kasir-toggle"
						type="button"
						class="relative h-6 w-12 cursor-pointer rounded-full transition-colors duration-300 md:h-7 md:w-14 {s.paymentMethod ===
						'tunai'
							? 'bg-emerald-500'
							: 'bg-slate-300'}"
						onclick={() => (s.paymentMethod = s.paymentMethod === 'tunai' ? 'non-tunai' : 'tunai')}
						onkeydown={(e) =>
							e.key === 'Enter' &&
							(s.paymentMethod = s.paymentMethod === 'tunai' ? 'non-tunai' : 'tunai')}
						aria-label="Toggle laci kasir"
					>
						<div
							class="absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow-sm transition-transform duration-300 md:h-6 md:w-6 {s.paymentMethod ===
							'tunai'
								? 'translate-x-6 md:translate-x-7'
								: 'translate-x-0'}"
						></div>
					</button>
				</div>
			</div>

			{#if s.error}
				<div class="mt-1 text-center text-sm font-bold text-rose-600 md:text-base">
					{s.error}
				</div>
			{/if}

			<!-- Embedded Submit Button on Tablet (hidden on mobile, visible on md:) -->
			<div class="mt-2 hidden pt-2 md:block">
				<button
					type="submit"
					class="w-full cursor-pointer rounded-2xl bg-gradient-to-r from-pink-600 via-pink-500 to-rose-500 py-4 text-base font-extrabold text-white shadow-lg shadow-pink-500/25 transition-all duration-150 hover:opacity-95 active:scale-[0.98]"
				>
					Simpan Transaksi ({s.mode === 'pemasukan' ? '+ Pemasukan' : '- Pengeluaran'})
				</button>
			</div>
		</form>
	</div>
</div>
