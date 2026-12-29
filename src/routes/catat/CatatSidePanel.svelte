<script lang="ts">
	import type { createCatatState } from '$lib/stores/catatState.svelte';
	import { formatRupiah } from '$lib/utils/currency';
	import { formatWitaDateTime } from '$lib/utils/dateTime';
	import History from '@lucide/svelte/icons/history';
	import ArrowDownLeft from '@lucide/svelte/icons/arrow-down-left';
	import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
	import FileText from '@lucide/svelte/icons/file-text';

	type CatatState = ReturnType<typeof createCatatState>;

	let { s }: { s: CatatState } = $props();

	function formatWaktuTrx(isoStr: string): string {
		return Number.isFinite(Date.parse(isoStr))
			? formatWitaDateTime(isoStr, { hour: '2-digit', minute: '2-digit' })
			: '--:--';
	}
</script>

<!-- Right Column: Live Summary & Recent History (md:col-span-5) -->
<div class="flex flex-col gap-4 md:col-span-5 md:gap-5">
	<!-- Card 1: Live Preview (Ringkasan Entri) -->
	<div class="soft-float-card relative overflow-hidden p-5 md:p-6">
		<div class="mb-3 flex items-center justify-between">
			<span class="text-[11px] font-bold tracking-wider text-slate-400 uppercase">
				Pratinjau Catatan
			</span>
			<span
				class="rounded-full px-2.5 py-0.5 text-[11px] font-extrabold {s.mode === 'pemasukan'
					? 'bg-pink-50 text-pink-700'
					: 'bg-rose-50 text-rose-700'}"
			>
				{s.mode === 'pemasukan' ? '+ Pemasukan' : '- Pengeluaran'}
			</span>
		</div>

		<div class="my-2">
			<span class="text-xs font-semibold text-slate-400">Total Nominal</span>
			<div
				class="mt-0.5 text-2xl font-black tracking-tight {s.mode === 'pemasukan'
					? 'text-slate-900'
					: 'text-rose-600'} sm:text-3xl"
			>
				Rp {s.nominal || '0'}
			</div>
		</div>

		<div
			class="mt-4 flex flex-col gap-2.5 rounded-2xl border border-slate-100 bg-slate-50/70 p-3.5 text-xs"
		>
			<div class="flex items-center justify-between">
				<span class="font-medium text-slate-500">Waktu WITA</span>
				<span class="font-bold text-slate-800">{s.date} • {s.time}</span>
			</div>
			<div class="flex items-center justify-between">
				<span class="font-medium text-slate-500">Kategori</span>
				<span class="font-bold text-slate-800">{s.getJenisLabel(s.jenis)}</span>
			</div>
			<div class="flex items-center justify-between">
				<span class="font-medium text-slate-500">Keterangan</span>
				<span class="max-w-[180px] truncate font-bold text-slate-800"
					>{s.nama || '(belum diisi)'}</span
				>
			</div>
			<div class="flex items-center justify-between border-t border-slate-200/60 pt-2">
				<span class="font-medium text-slate-500">Aliran Dana</span>
				<span
					class="font-extrabold {s.paymentMethod === 'tunai'
						? 'text-emerald-700'
						: 'text-slate-700'}"
				>
					{s.paymentMethod === 'tunai' ? 'Laci Kasir (Tunai)' : 'Non-Tunai / Rekening'}
				</span>
			</div>
		</div>
	</div>

	<!-- Card 2: Riwayat Catatan Kas Hari Ini -->
	<div class="soft-float-card p-5 md:p-6">
		<div class="mb-3 flex items-center justify-between">
			<div>
				<div class="text-[11px] font-bold tracking-wider text-slate-400 uppercase">
					Aktivitas Hari Ini
				</div>
				<div class="text-sm font-bold text-slate-900 sm:text-base">Riwayat Catatan Kas</div>
			</div>
			<History class="h-4.5 w-4.5 text-slate-400" />
		</div>

		{#if s.isLoadingRecent}
			<div class="flex flex-col gap-2">
				{#each Array(3) as _, i (i)}
					<div class="h-12 w-full animate-pulse rounded-xl bg-slate-100"></div>
				{/each}
			</div>
		{:else if s.recentError && s.recentTransactions.length === 0}
			<div class="rounded-2xl border border-dashed border-rose-200 bg-rose-50/60 p-6 text-center">
				<div class="text-xs font-bold text-rose-700">Gagal memuat aktivitas terbaru</div>
				<div class="mt-0.5 text-[11px] text-rose-500">Periksa koneksi lalu coba lagi</div>
				<button
					type="button"
					onclick={() => s.loadRecentTransactions()}
					class="mt-3 cursor-pointer rounded-full bg-white px-4 py-2 text-xs font-black text-rose-600 ring-1 ring-rose-200 transition-all hover:bg-rose-100 active:scale-95"
				>
					Muat ulang aktivitas
				</button>
			</div>
		{:else if s.recentTransactions.length === 0}
			<div class="rounded-2xl border border-dashed border-slate-200 p-6 text-center">
				<FileText class="mx-auto mb-1.5 h-6 w-6 text-slate-300" />
				<div class="text-xs font-bold text-slate-600">Belum Ada Catatan Manual</div>
				<div class="mt-0.5 text-[11px] text-slate-400">
					Transaksi yang Anda catat hari ini akan tampil di sini
				</div>
			</div>
		{:else}
			<div class="flex flex-col gap-2">
				{#each s.recentTransactions.slice(0, 4) as trx, i (trx.id ?? `${trx.waktu ?? ''}-${i}`)}
					<div
						class="flex items-center justify-between rounded-xl border border-slate-100 bg-white p-2.5 transition-all hover:bg-slate-50"
					>
						<div class="flex min-w-0 items-center gap-2.5">
							<div
								class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg {trx.tipe ===
								'in'
									? 'bg-emerald-50 text-emerald-600'
									: 'bg-rose-50 text-rose-600'}"
							>
								{#if trx.tipe === 'in'}
									<ArrowDownLeft class="h-4 w-4 stroke-[2.5]" />
								{:else}
									<ArrowUpRight class="h-4 w-4 stroke-[2.5]" />
								{/if}
							</div>
							<div class="min-w-0 flex-1">
								<div class="truncate text-xs font-bold text-slate-800">
									{trx.deskripsi || (trx.tipe === 'in' ? 'Pemasukan' : 'Pengeluaran')}
								</div>
								<div class="text-[10px] font-medium text-slate-400">
									{formatWaktuTrx(trx.waktu || '')} · {trx.metode_bayar === 'tunai'
										? 'Tunai'
										: 'Non-Tunai'}
								</div>
							</div>
							{#if trx.localStatus}
								<div class="text-[10px] font-bold text-amber-800">
									{trx.localStatus === 'review' ? 'Perlu diperiksa' : 'Belum tersinkron'}
								</div>
							{/if}
						</div>
						<div
							class="shrink-0 pl-2 text-xs font-extrabold {trx.tipe === 'in'
								? 'text-emerald-700'
								: 'text-rose-700'}"
						>
							{trx.tipe === 'in' ? '+' : '-'}Rp {formatRupiah(trx.nominal)}
						</div>
					</div>
				{/each}
			</div>
		{/if}
	</div>
</div>
