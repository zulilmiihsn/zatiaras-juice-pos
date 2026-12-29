<script lang="ts">
	import PageHeader from '$lib/components/shared/PageHeader.svelte';
	import { onMount } from 'svelte';
	import NotifModal from '$lib/components/shared/NotifModal.svelte';
	import { createCatatState } from '$lib/stores/catatState.svelte';
	import { canUseOfflineCatat } from '$lib/services/offlineRecords';
	import CatatFormCard from './CatatFormCard.svelte';
	import CatatSidePanel from './CatatSidePanel.svelte';

	const s = createCatatState();

	let offline = $state(false);
	let mounted = $state(false);
	let offlineAllowed = $state(false);
	const localMode = $derived(offline || s.serviceDown);
	const permitted = $derived(mounted && (!localMode || offlineAllowed));
	onMount(() => {
		const update = () => {
			offline = !navigator.onLine;
			offlineAllowed = canUseOfflineCatat();
			mounted = true;
		};
		const onOnline = () => {
			update();
			void s.loadRecentTransactions();
		};
		const onSync = (event: Event) => {
			const { synced } = (event as CustomEvent<{ synced: number }>).detail;
			if (permitted) void s.loadRecentTransactions(synced === 0);
		};
		update();
		void s.init();
		const timer = setInterval(update, 5000);
		window.addEventListener('online', onOnline);
		window.addEventListener('offline', update);
		window.addEventListener('storage', update);
		window.addEventListener('pending-sync-result', onSync);
		return () => {
			clearInterval(timer);
			window.removeEventListener('online', onOnline);
			window.removeEventListener('offline', update);
			window.removeEventListener('storage', update);
			window.removeEventListener('pending-sync-result', onSync);
		};
	});
</script>

{#if !permitted}
	<main class="page-content p-6">
		{#if mounted && !offline && s.serviceDown}
			<h1 class="text-xl font-bold">Gagal memuat aktivitas terbaru</h1>
			<p>Belum ada salinan Catat untuk sesi ini. Periksa koneksi lalu coba lagi.</p>
			<button
				type="button"
				disabled={s.isLoadingRecent}
				onclick={() => s.loadRecentTransactions()}
				class="mt-3 rounded-full bg-white px-4 py-2 text-sm font-bold text-rose-700 ring-1 ring-rose-200"
				>Muat ulang aktivitas</button
			>
		{:else}
			<h1 class="text-xl font-bold">Catat belum tersedia offline</h1>
			<p>Buka Catat saat online dengan akun dan cabang yang sama.</p>
		{/if}
	</main>
{/if}
<NotifModal
	show={s.showNotifModal}
	message={s.notifModalMsg}
	type={s.notifModalType}
	onClose={s.closeNotifModal}
/>

<div
	class="bg-canvas flex min-h-full w-full max-w-full flex-col overflow-x-hidden"
	style:display={permitted ? undefined : 'none'}
>
	<PageHeader
		title="Pencatatan Keuangan"
		subtitle="Catat pemasukan atau pengeluaran operasional kios"
	>
		<!-- Mode Switcher Pill on the Wave -->
		<div
			class="relative z-10 mx-auto flex w-full max-w-sm overflow-hidden rounded-full border border-white/40 bg-white/25 p-1 shadow-sm backdrop-blur-xl md:max-w-md"
		>
			<!-- Indicator Slide -->
			<div
				class="absolute top-1 bottom-1 left-1 z-0 w-[calc(50%-4px)] rounded-full bg-white shadow-md transition-transform duration-200 ease-out"
				style="transform: translateX({s.mode === 'pengeluaran' ? '100%' : '0'});"
			></div>
			<button
				class="z-10 h-9 min-h-0 flex-1 cursor-pointer rounded-full text-xs font-bold transition-all duration-200 focus:outline-none md:h-10 md:text-sm {s.mode ===
				'pemasukan'
					? 'text-pink-700'
					: 'text-white'}"
				type="button"
				aria-pressed={s.mode === 'pemasukan'}
				onclick={s.handleSetPemasukan}
			>
				+ Pemasukan
			</button>
			<button
				class="z-10 h-9 min-h-0 flex-1 cursor-pointer rounded-full text-xs font-bold transition-all duration-200 focus:outline-none md:h-10 md:text-sm {s.mode ===
				'pengeluaran'
					? 'text-rose-700'
					: 'text-white'}"
				type="button"
				aria-pressed={s.mode === 'pengeluaran'}
				onclick={s.handleSetPengeluaran}
			>
				- Pengeluaran
			</button>
		</div>
	</PageHeader>

	<main aria-label="Halaman catat pemasukan pengeluaran" class="page-content page-sheet-body">
		{#if localMode}
			<p class="mb-3 rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
				Mode lokal. Catatan menunggu sinkronisasi dan belum masuk laporan.
			</p>
		{/if}
		<div class="mx-auto flex w-full max-w-5xl flex-1 flex-col">
			<!-- 2-Column Responsive Grid on Tablet (1-col on Mobile) -->
			<div class="grid grid-cols-1 gap-5 md:grid-cols-12 md:items-start md:gap-6">
				<CatatFormCard {s} />
				<CatatSidePanel {s} />
			</div>
		</div>
	</main>

	<!-- Button Simpan on Mobile (Floating at bottom, hidden on md:) -->
	<div class="z-nav fixed right-0 bottom-[68px] left-0 px-4 pt-2 pb-2 md:hidden">
		<div class="mx-auto max-w-md">
			<button
				type="submit"
				form="catat-form"
				class="w-full cursor-pointer rounded-full bg-gradient-to-r from-pink-600 via-pink-500 to-rose-500 py-3.5 text-base font-bold text-white shadow-lg shadow-pink-500/25 transition-all duration-150 hover:opacity-95 active:scale-[0.98]"
			>
				Simpan Transaksi
			</button>
		</div>
	</div>
</div>

<style>
	main {
		flex: 1 1 auto;
	}
</style>
