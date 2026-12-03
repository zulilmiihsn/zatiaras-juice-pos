<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import { requireAuth } from '$lib/utils/authGuard';
	import { isKasirRole, isPemilikRole } from '$lib/utils/roles';
	import { createPosCart } from '$lib/stores/posCart.svelte';
	import { hasManagedCashierSession } from '$lib/auth/offlineSession';
	import { clearUserRole, userProfile } from '$lib/stores/userRole.svelte';
	import { hydrateSessionRole } from '$lib/services/sessionService';
	import {
		fetchKioskPos,
		provideKioskPos,
		type KioskPosSession
	} from '$lib/services/kioskPosSession';

	let { children }: { children: Snippet } = $props();

	let kiosk: KioskPosSession | null = null;
	let cart: ReturnType<typeof createPosCart> | null = null;
	let ready = $state(false);
	let failureMessage = $state('');
	provideKioskPos(() => (kiosk && cart ? { session: kiosk, cart } : null));

	async function identify() {
		failureMessage = '';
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
				const matchesWebUser = (user: unknown) =>
					typeof user === 'object' &&
					user !== null &&
					'id' in user &&
					user.id === userId &&
					'branch' in user &&
					user.branch === branch &&
					'role' in user &&
					(isKasirRole(user.role) || isPemilikRole(user.role));
				if (!kiosk.pairedWebSession || !matchesWebUser(userProfile.value)) clearUserRole();
				if (kiosk.pairedWebSession)
					void hydrateSessionRole({ cache: 'no-store', acceptUser: matchesWebUser });
				cart = createPosCart(
					`pos_kiosk_cart:${JSON.stringify([branch, userId, shiftStatus.state === 'open' ? shiftStatus.id : null])}`
				);
			}
			if (!kiosk && hasManagedCashierSession())
				throw new Error(
					'Sambungkan internet untuk memeriksa sesi kasir sebelum menerima pembayaran.'
				);
			ready = kiosk !== null || (await requireAuth());
		} catch (error) {
			failureMessage =
				error instanceof Error ? error.message : 'Status kasir belum bisa diperiksa.';
		}
	}

	onMount(() => void identify());
</script>

{#if ready}
	{@render children()}
{:else if failureMessage}
	<div class="page-content p-6">
		<p role="status">{failureMessage}</p>
		<button type="button" class="mr-3 font-semibold underline" onclick={identify}>Coba lagi</button>
		<a href="/login" class="font-semibold underline">Masuk kembali</a>
	</div>
{:else}
	<p role="status" class="page-content p-6">Menyiapkan kasir…</p>
{/if}
