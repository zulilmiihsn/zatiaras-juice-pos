<script lang="ts">
	import { onMount } from 'svelte';
	import RiwayatPageView from '$lib/components/riwayat/RiwayatPageView.svelte';

	// If an entry module fails to load, a native link still works without hydration.
	let mounted = $state(false);
	onMount(() => {
		mounted = true;
	});
</script>

{#if mounted}
	<RiwayatPageView mode="umum" offline />
{:else}
	<main
		class="bg-canvas flex min-h-dvh flex-col items-center justify-center gap-3 px-5 text-center"
	>
		<p>Menyiapkan riwayat struk di HP ini…</p>
		<a class="font-semibold text-pink-700 underline" href="/offline/struk" data-sveltekit-reload>
			Muat ulang riwayat struk
		</a>
	</main>
{/if}
