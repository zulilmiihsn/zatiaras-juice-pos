<script lang="ts">
	import { isOwnerRole } from '$lib/utils/roles';
	import PageHeader from '$lib/components/shared/PageHeader.svelte';
	import { goto } from '$app/navigation';
	import { onMount } from 'svelte';
	import ArrowLeft from '@lucide/svelte/icons/arrow-left';
	import HeaderBackButton from '$lib/components/shared/HeaderBackButton.svelte';
	import Utensils from '@lucide/svelte/icons/utensils';
	import Shield from '@lucide/svelte/icons/shield';
	import History from '@lucide/svelte/icons/history';
	import Archive from '@lucide/svelte/icons/archive';
	import Boxes from '@lucide/svelte/icons/boxes';
	import ReceiptText from '@lucide/svelte/icons/receipt-text';
	import MessageSquareText from '@lucide/svelte/icons/message-square-text';
	import Smartphone from '@lucide/svelte/icons/smartphone';
	import { userRole } from '$lib/stores/userRole.svelte';
	import { customerFeedback } from '$lib/stores/customerFeedback.svelte';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const openFeedback = $derived(customerFeedback.current?.openCount ?? 0);

	onMount(() => {
		if (!isOwnerRole(userRole.value)) {
			goto('/unauthorized');
		}
	});
</script>

<div class="page-content bg-canvas flex min-h-dvh flex-col pb-20">
	<PageHeader variant="compact">
		<div class="mx-auto flex w-full max-w-5xl items-center justify-between">
			<HeaderBackButton href="/pengaturan" label="Kembali ke Pengaturan">
				<ArrowLeft class="h-5 w-5 stroke-[2.2]" />
			</HeaderBackButton>
			<h1 class="text-lg font-bold tracking-tight text-white drop-shadow-xs">Pengaturan Pemilik</h1>
			<div class="h-10 w-10"></div>
		</div>
	</PageHeader>

	<!-- Main Container -->
	<div class="relative z-20 mx-auto -mt-6 flex w-full max-w-5xl flex-1 flex-col gap-4 px-4 md:px-6">
		<div class="grid w-full grid-cols-2 gap-3.5 md:grid-cols-3 md:gap-5">
			<!-- 1. Manajemen Menu -->
			<a
				href="/pengaturan/pemilik/manajemenmenu"
				class="soft-float-card group flex flex-col justify-between p-5 text-left transition-all duration-200 hover:shadow-lg active:scale-[0.98]"
			>
				<div>
					<div
						class="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-pink-50 text-pink-600 shadow-2xs transition-transform group-hover:scale-105 md:h-12 md:w-12"
					>
						<Utensils class="h-6 w-6 stroke-[2.2]" />
					</div>
					<h2 class="text-sm font-black text-slate-900 md:text-base">Manajemen Menu</h2>
					<p class="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-500 md:text-sm">
						Kelola daftar produk, kategori, varian es/gula & ekstra
					</p>
				</div>
				<div class="mt-3 flex items-center text-[11px] font-bold text-pink-600 md:text-xs">
					<span>Buka Menu &rarr;</span>
				</div>
			</a>

			<!-- 2. Manajemen & Alarm Stok -->
			<a
				href="/pengaturan/pemilik/stok"
				class="soft-float-card group relative flex flex-col justify-between border-pink-200/80 bg-gradient-to-b from-pink-50/40 to-white p-5 text-left transition-all duration-200 hover:shadow-lg active:scale-[0.98] md:p-6"
			>
				<div>
					<div
						class="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-rose-100 text-rose-600 shadow-2xs transition-transform group-hover:scale-105 md:h-12 md:w-12"
					>
						<Boxes class="h-6 w-6 stroke-[2.2]" />
					</div>
					<h2 class="text-sm font-black text-slate-900 md:text-base">Pengaturan Stok</h2>
					<p class="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-500 md:text-sm">
						Kebijakan kunci checkout stok habis & alarm notifikasi
					</p>
				</div>
				<div class="mt-3 flex items-center text-[11px] font-bold text-rose-600 md:text-xs">
					<span>Kelola Stok &rarr;</span>
				</div>
			</a>

			<!-- 3. Pengaturan Pajak (BARU) -->
			<a
				href="/pengaturan/pemilik/pajak"
				class="soft-float-card group relative flex flex-col justify-between border-pink-200/80 bg-gradient-to-b from-pink-50/40 to-white p-5 text-left transition-all duration-200 hover:shadow-lg active:scale-[0.98] md:p-6"
			>
				<span
					class="absolute top-3.5 right-3.5 rounded-full bg-pink-600 px-2 py-0.5 text-[9px] font-black text-white shadow-xs md:text-[10px]"
				>
					Baru
				</span>
				<div>
					<div
						class="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-pink-100 text-pink-600 shadow-2xs transition-transform group-hover:scale-105 md:h-12 md:w-12"
					>
						<ReceiptText class="h-6 w-6 stroke-[2.2]" />
					</div>
					<h2 class="text-sm font-black text-slate-900 md:text-base">Pengaturan Pajak</h2>
					<p class="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-500 md:text-sm">
						PPh Final 0,5%, PBJT Restoran 10%, PPN & Pajak Kustom
					</p>
				</div>
				<div class="mt-3 flex items-center text-[11px] font-bold text-pink-600 md:text-xs">
					<span>Atur Pajak &rarr;</span>
				</div>
			</a>

			<!-- 4. Ganti Keamanan -->
			<a href="/pengaturan/pemilik/gantikeamanan" class="soft-float-card group owner-menu-card">
				<div>
					<div
						class="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-blue-50 text-blue-600 shadow-2xs transition-transform group-hover:scale-105 md:h-12 md:w-12"
					>
						<Shield class="h-6 w-6 stroke-[2.2]" />
					</div>
					<h2 class="text-sm font-black text-slate-900 md:text-base">Ganti Keamanan</h2>
					<p class="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-500 md:text-sm">
						Ubah password akun pemilik & otorisasi PIN kasir
					</p>
				</div>
				<div class="mt-3 flex items-center text-[11px] font-bold text-blue-600 md:text-xs">
					<span>Atur Sandi &rarr;</span>
				</div>
			</a>

			<!-- 5. Riwayat Transaksi -->
			<a href="/pengaturan/pemilik/riwayat" class="soft-float-card group owner-menu-card">
				<div>
					<div
						class="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-amber-50 text-amber-600 shadow-2xs transition-transform group-hover:scale-105 md:h-12 md:w-12"
					>
						<History class="h-6 w-6 stroke-[2.2]" />
					</div>
					<h2 class="text-sm font-black text-slate-900 md:text-base">Riwayat Transaksi</h2>
					<p class="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-500 md:text-sm">
						Pantau dan hapus transaksi hari ini jika ada koreksi
					</p>
				</div>
				<div class="mt-3 flex items-center text-[11px] font-bold text-amber-600 md:text-xs">
					<span>Buka Riwayat &rarr;</span>
				</div>
			</a>

			<!-- 6. Arsip Data -->
			<a href="/pengaturan/pemilik/arsip" class="soft-float-card group owner-menu-card">
				<div>
					<div
						class="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-emerald-50 text-emerald-600 shadow-2xs transition-transform group-hover:scale-105 md:h-12 md:w-12"
					>
						<Archive class="h-6 w-6 stroke-[2.2]" />
					</div>
					<h2 class="text-sm font-black text-slate-900 md:text-base">Arsip Data</h2>
					<p class="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-500 md:text-sm">
						Arsipkan rekaman lama agar memori database tetap ringan
					</p>
				</div>
				<div class="mt-3 flex items-center text-[11px] font-bold text-emerald-600 md:text-xs">
					<span>Kelola Arsip &rarr;</span>
				</div>
			</a>

			<!-- 7. Masukan Pelanggan -->
			<a href="/pengaturan/pemilik/masukan" class="soft-float-card group owner-menu-card relative">
				{#if openFeedback > 0}
					<span
						class="absolute top-3.5 right-3.5 flex h-6 min-w-6 items-center justify-center rounded-full bg-rose-600 px-1.5 text-xs font-black text-white"
					>
						<span aria-hidden="true">{openFeedback}</span>
						<span class="sr-only">{openFeedback} masukan belum selesai</span>
					</span>
				{/if}
				<div>
					<div
						class="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-pink-50 text-pink-600 shadow-2xs transition-transform group-hover:scale-105 md:h-12 md:w-12"
					>
						<MessageSquareText class="h-6 w-6 stroke-[2.2]" />
					</div>
					<h2 class="text-sm font-black text-slate-900 md:text-base">Masukan Pelanggan</h2>
					<p class="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-500 md:text-sm">
						Baca dan balas masukan pelanggan dari website
					</p>
				</div>
				<div class="mt-3 flex items-center text-[11px] font-bold text-pink-600 md:text-xs">
					<span>Baca Masukan &rarr;</span>
				</div>
			</a>

			{#if data.kioskBranch}
				<!-- 8. Status dan Sinkron Kasir -->
				<a href="/pengaturan/pemilik/kasir" class="soft-float-card group owner-menu-card">
					<div>
						<div
							class="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-rose-50 text-rose-600 shadow-2xs transition-transform group-hover:scale-105 md:h-12 md:w-12"
						>
							<Smartphone class="h-6 w-6 stroke-[2.2]" />
						</div>
						<h2 class="text-sm font-black text-slate-900 md:text-base">Status dan Sinkron Kasir</h2>
						<p class="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-500 md:text-sm">
							Cek kondisi kasir cabang & perbarui daftar menu di HP kasir
						</p>
					</div>
					<div class="mt-3 flex items-center text-[11px] font-bold text-rose-600 md:text-xs">
						<span>Kelola Kasir &rarr;</span>
					</div>
				</a>
			{/if}
		</div>
	</div>
</div>
