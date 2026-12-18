<script lang="ts">
	import { page } from '$app/state';
	import { onMount } from 'svelte';
	import OfflineSummaryView from '$lib/components/shared/OfflineSummaryView.svelte';
	import RiwayatPageView from '$lib/components/riwayat/RiwayatPageView.svelte';

	// The prerendered shell has no query string; read it only after hydration.
	let mounted = $state(false);
	onMount(() => {
		mounted = true;
	});
	const view = $derived(mounted ? page.url.searchParams.get('view') : null);
</script>

{#if view === 'beranda' || view === 'laporan'}
	{#key view}<OfflineSummaryView {view} />{/key}
{:else if view === 'struk'}
	<RiwayatPageView mode="umum" offline />
{:else}
	<main
		class="flex min-h-dvh items-center justify-center bg-[#faf8f6] px-5 text-center text-[#241f21]"
	>
		<section class="max-w-sm space-y-3">
			<h1 class="text-2xl font-bold tracking-normal">Koneksi terputus</h1>
			<p class="text-sm leading-6 text-[#6d6165]">
				Halaman ini memerlukan internet. Jika perangkat sudah disiapkan, buka kasir untuk mencatat
				penjualan offline.
			</p>
			<a class="block font-semibold text-pink-700 underline" href="/pos" data-sveltekit-reload
				>Buka kasir</a
			>
			<a class="block font-semibold text-pink-700 underline" href="/catat" data-sveltekit-reload
				>Buka Catat</a
			>
			<a class="block font-semibold text-pink-700 underline" href="/offline/struk"
				>Riwayat struk offline</a
			>
			<a
				data-sveltekit-reload
				class="inline-flex min-h-11 items-center justify-center rounded-lg bg-pink-500 px-5 text-sm font-semibold text-white shadow-sm transition-transform duration-200 active:scale-[0.98]"
				href="/"
			>
				Coba lagi
			</a>
		</section>
	</main>
{/if}
