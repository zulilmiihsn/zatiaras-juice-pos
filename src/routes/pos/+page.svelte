<script lang="ts">
	import { onMount } from 'svelte';
	import KioskCashier from '$lib/components/pos/KioskCashier.svelte';
	import LegacyPos from '$lib/components/pos/LegacyPos.svelte';
	import { loadKioskPosSession, type KioskPosResult } from '$lib/auth/kioskPosSession';
	import { requireAuth } from '$lib/utils/authGuard';

	let selection = $state<KioskPosResult | null>(null);
	let checkoutBlocked = $state(false);
	let operationId = $state('');

	onMount(() => {
		let disposed = false;
		let request = 0;
		let retryTimer: ReturnType<typeof setTimeout> | undefined;
		let retryDelay = 1_000;
		operationId = crypto.randomUUID();

		async function refresh() {
			clearTimeout(retryTimer);
			const current = ++request;
			const next = await loadKioskPosSession();
			if (disposed || current !== request) return;
			if (selection?.kind === 'kiosk') {
				const previous = selection.session;
				// Reconnection must never unmount the current cart or move it to another shift.
				if (
					next.kind !== 'kiosk' ||
					next.session.branch !== previous.branch ||
					next.session.userId !== previous.userId ||
					(previous.shiftStatus.state === 'open' &&
						(next.session.shiftStatus.state !== 'open' ||
							next.session.shiftStatus.id !== previous.shiftStatus.id))
				) {
					checkoutBlocked = true;
					return;
				}
			} else if (next.kind === 'legacy' && !(await requireAuth())) return;
			if (!disposed && current === request) {
				checkoutBlocked = false;
				selection = next;
				if (next.kind === 'kiosk' && next.offline && navigator.onLine) {
					// The network event can arrive before requests actually reach the server.
					retryTimer = setTimeout(() => void refresh(), retryDelay);
					retryDelay = Math.min(retryDelay * 2, 15_000);
				} else {
					retryDelay = 1_000;
				}
			}
		}

		const reconnect = () => {
			if (selection?.kind === 'kiosk' || selection?.kind === 'unavailable') void refresh();
		};

		void refresh();
		window.addEventListener('online', reconnect);
		return () => {
			disposed = true;
			clearTimeout(retryTimer);
			window.removeEventListener('online', reconnect);
		};
	});
</script>

{#if selection?.kind === 'kiosk'}
	{#key selection.session.branch + ':' + selection.session.userId}
		<KioskCashier
			atPos
			{checkoutBlocked}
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
