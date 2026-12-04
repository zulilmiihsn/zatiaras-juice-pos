<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import { requireAuth } from '$lib/utils/authGuard';
	import { isKasirRole, isPemilikRole } from '$lib/utils/roles';
	import { createPosCart } from '$lib/stores/posCart.svelte';
	import {
		getOfflineSessionRevision,
		hasManagedCashierSession,
		markManagedCashierSession
	} from '$lib/auth/offlineSession';
	import {
		clearKioskOfflineSession,
		readKioskOfflineSession,
		rememberKioskOfflineSession
	} from '$lib/auth/kioskOfflineSession';
	import { clearUserRole, userProfile } from '$lib/stores/userRole.svelte';
	import { hydrateSessionRole } from '$lib/services/sessionService';
	import {
		fetchKioskPos,
		isKioskTransportError,
		kioskPosCartKey,
		provideKioskPos,
		type KioskPosSession
	} from '$lib/services/kioskPosSession';
	import { verifyKioskOfflineShell } from '$lib/services/kioskOfflineReadiness';
	import { probeKioskOutbox, readKioskSales, syncKioskSales } from '$lib/services/kioskSaleOutbox';

	let { children }: { children: Snippet } = $props();

	let kiosk: KioskPosSession | null = null;
	let cart: ReturnType<typeof createPosCart> | null = null;
	let sessionRevision: string | null = null;
	let ready = $state(false);
	let failureMessage = $state('');
	let offline = $state(false);
	let storageReady = $state(false);
	let queued = $state<{ pending: number; review: { id: string; message: string }[] }>({
		pending: 0,
		review: []
	});
	let disposed = false;
	let ticking = false;
	let identifying = false;

	function stillCurrent() {
		try {
			return !disposed && getOfflineSessionRevision() === sessionRevision;
		} catch {
			return false;
		}
	}
	function queueReady() {
		if (!storageReady || !kiosk || !stillCurrent()) return false;
		const local = readKioskOfflineSession();
		return (
			local?.branch === kiosk.branch &&
			local.userId === kiosk.userId &&
			local.shiftStatus.state === 'open' &&
			kiosk.shiftStatus.state === 'open' &&
			local.shiftStatus.id === kiosk.shiftStatus.id &&
			JSON.stringify(local.products) === JSON.stringify(kiosk.products)
		);
	}
	provideKioskPos(() =>
		kiosk && cart
			? { session: kiosk, cart, offline: () => offline, queueReady, queued: () => queued }
			: null
	);

	async function prepareStorage() {
		storageReady =
			Boolean(navigator.locks) && (await verifyKioskOfflineShell()) && (await probeKioskOutbox());
	}

	async function observeQueue(deliver = false) {
		const active = kiosk;
		if (!active || !stillCurrent()) return;
		try {
			if (deliver) await syncKioskSales(active, stillCurrent);
			const rows = await readKioskSales(active);
			if (!stillCurrent()) return;
			queued = {
				pending: rows.filter((row) => !row.review).length,
				review: rows.flatMap((row) =>
					row.review ? [{ id: row.sale.id, message: row.review }] : []
				)
			};
		} catch {
			// Do not imply a restricted database is ready for a new sale.
			storageReady = false;
		}
	}

	async function identify() {
		if (identifying) return;
		identifying = true;
		failureMessage = '';
		try {
			sessionRevision = getOfflineSessionRevision();
			let transportFailed = !navigator.onLine;
			if (!transportFailed) {
				try {
					const result = await fetchKioskPos();
					if (!stillCurrent()) return;
					kiosk = result;
					if (kiosk) {
						markManagedCashierSession();
						rememberKioskOfflineSession(kiosk);
					} else clearKioskOfflineSession();
				} catch (cause) {
					if (!stillCurrent()) return;
					if (!isKioskTransportError(cause)) {
						clearKioskOfflineSession();
						throw cause;
					}
					transportFailed = true;
				}
			}
			if (!stillCurrent()) return;
			if (transportFailed) {
				const snapshot = readKioskOfflineSession();
				if (snapshot && (await verifyKioskOfflineShell())) {
					kiosk = snapshot;
					offline = true;
				}
			}
			if (!stillCurrent()) return;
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
				if (kiosk.pairedWebSession && !offline)
					void hydrateSessionRole({ cache: 'no-store', acceptUser: matchesWebUser });
				cart = createPosCart(
					kioskPosCartKey(branch, userId, shiftStatus.state === 'open' ? shiftStatus.id : null)
				);
				ready = true;
				void prepareStorage();
				void observeQueue(!offline);
				return;
			}
			if (hasManagedCashierSession())
				throw new Error(
					'Sambungkan internet untuk memeriksa sesi kasir sebelum menerima pembayaran.'
				);
			ready = await requireAuth();
		} catch (error) {
			failureMessage =
				error instanceof Error ? error.message : 'Status kasir belum bisa diperiksa.';
		} finally {
			identifying = false;
		}
	}

	async function tick() {
		if (ticking || !kiosk || !stillCurrent()) return;
		ticking = true;
		try {
			if (navigator.onLine && offline) {
				try {
					const live = await fetchKioskPos();
					if (!stillCurrent()) return;
					if (live?.branch === kiosk.branch && live.userId === kiosk.userId) {
						rememberKioskOfflineSession(live);
						offline = false;
					} else clearKioskOfflineSession();
				} catch (error) {
					if (stillCurrent() && !isKioskTransportError(error)) clearKioskOfflineSession();
				}
			}
			if (!storageReady && navigator.onLine) await prepareStorage();
			await observeQueue(!offline && navigator.onLine);
		} finally {
			ticking = false;
		}
	}

	onMount(() => {
		const disconnected = () => {
			if (kiosk) offline = true;
		};
		const refresh = () => {
			void tick();
		};
		const timer = setInterval(refresh, 15000);
		window.addEventListener('online', refresh);
		window.addEventListener('offline', disconnected);
		window.addEventListener('kiosk-outbox-changed', refresh);
		navigator.serviceWorker?.addEventListener('controllerchange', refresh);
		void identify();
		return () => {
			disposed = true;
			clearInterval(timer);
			window.removeEventListener('online', refresh);
			window.removeEventListener('offline', disconnected);
			window.removeEventListener('kiosk-outbox-changed', refresh);
			navigator.serviceWorker?.removeEventListener('controllerchange', refresh);
		};
	});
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
