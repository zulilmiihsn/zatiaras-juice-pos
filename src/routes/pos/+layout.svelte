<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import { requireAuth } from '$lib/utils/authGuard';
	import { createPosCart } from '$lib/stores/posCart.svelte';
	import {
		fetchKioskPos,
		provideKioskPos,
		type KioskPosSession
	} from '$lib/services/kioskPosSession';

	let { children }: { children: Snippet } = $props();

	let kiosk: KioskPosSession | null = null;
	let cart: ReturnType<typeof createPosCart> | null = null;
	let ready = $state(false);
	let failed = $state(false);
	provideKioskPos(() => (kiosk && cart ? { session: kiosk, cart } : null));

	async function identify() {
		failed = false;
		try {
			if (navigator.onLine) {
				try {
					kiosk = await fetchKioskPos();
				} catch (cause) {
					// A newly opened offline tab can still report onLine before its first request.
					// The legacy guard independently verifies the web session or its offline snapshot.
					if (!(cause instanceof TypeError)) throw cause;
				}
			}
			if (kiosk) {
				const { branch, userId, shiftStatus } = kiosk;
				cart = createPosCart(
					`pos_kiosk_cart:${JSON.stringify([branch, userId, shiftStatus.state === 'open' ? shiftStatus.id : null])}`
				);
			}
			ready = kiosk !== null || (await requireAuth());
		} catch {
			failed = true;
		}
	}

	onMount(() => void identify());
</script>

{#if ready}
	{@render children()}
{:else if failed}
	<div class="page-content p-6">
		<p role="status">Status kasir belum bisa diperiksa.</p>
		<button type="button" class="font-semibold underline" onclick={identify}>Coba lagi</button>
	</div>
{:else}
	<p role="status" class="page-content p-6">Menyiapkan kasir…</p>
{/if}
