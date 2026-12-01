<script lang="ts">
	import { onMount } from 'svelte';
	import KioskCashier from '$lib/components/pos/KioskCashier.svelte';
	import LegacyPos from '$lib/components/pos/LegacyPos.svelte';
	import { loadKioskPosSession, type KioskPosResult } from '$lib/auth/kioskPosSession';
	import { requireAuth } from '$lib/utils/authGuard';

	let selection = $state<KioskPosResult | null>(null);
	let operationId = $state('');

	onMount(() => {
		let disposed = false;
		let request = 0;
		operationId = crypto.randomUUID();

		async function refresh() {
			const current = ++request;
			const next = await loadKioskPosSession();
			if (next.kind === 'legacy' && !(await requireAuth())) return;
			if (!disposed && current === request) selection = next;
		}

		const reconnect = () => {
			if (selection?.kind === 'kiosk' || selection?.kind === 'unavailable') void refresh();
		};

		void refresh();
		window.addEventListener('online', reconnect);
		return () => {
			disposed = true;
			window.removeEventListener('online', reconnect);
		};
	});
</script>

{#if selection?.kind === 'kiosk'}
	{#key selection.session.branch + ':' + selection.session.userId}
		<KioskCashier
			atPos
			usingSnapshot={selection.offline}
			data={{ user: selection.session, operationId }}
		/>
	{/key}
{:else if selection?.kind === 'legacy'}
	<LegacyPos />
{:else if selection?.kind === 'unavailable'}
	<main class="page-content mx-auto max-w-lg p-6">
		<h1 class="text-xl font-bold">Kasir</h1>
		<p>
			Sesi, shift, atau katalog belum siap. Sambungkan internet dan masuk kembali sebelum menerima
			pembayaran.
		</p>
		<a href="/login">Masuk</a>
	</main>
{:else}
	<p role="status" class="p-6">Menyiapkan kasir…</p>
{/if}
