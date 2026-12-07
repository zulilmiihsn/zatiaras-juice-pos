<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import { requireAuth } from '$lib/utils/authGuard';
	import { isKasirRole, isPemilikRole } from '$lib/utils/roles';
	import { createPosCart } from '$lib/stores/posCart.svelte';
	import { getOfflineSessionRevision, hasManagedCashierSession } from '$lib/auth/offlineSession';
	import { readKioskOfflineSession } from '$lib/auth/kioskOfflineSession';
	import { clearUserRole, userProfile } from '$lib/stores/userRole.svelte';
	import { hydrateSessionRole } from '$lib/services/sessionService';
	import {
		isKioskTransportError,
		kioskPosCartKey,
		provideKioskPos,
		type KioskPosSession,
		type KioskReviewEntry
	} from '$lib/services/kioskPosSession';
	import { roundMoney } from '$lib/utils/money';
	import {
		prepareKioskStorage,
		refreshKioskSnapshot,
		verifyKioskOfflineShell
	} from '$lib/services/kioskOfflineReadiness';
	import { readKioskSales } from '$lib/services/kioskSaleOutbox';
	import PosStatusCard from '$lib/components/pos/PosStatusCard.svelte';
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import TriangleAlert from '@lucide/svelte/icons/triangle-alert';

	let { children }: { children: Snippet } = $props();

	let kiosk: KioskPosSession | null = null;
	let cart: ReturnType<typeof createPosCart> | null = null;
	let sessionRevision: string | null = null;
	let ready = $state(false);
	let failureMessage = $state('');
	let offline = $state(false);
	let storageReady = $state(false);
	let queued = $state<{ pending: number; review: KioskReviewEntry[] }>({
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
		storageReady = await prepareKioskStorage();
	}

	let queueRead = 0;
	async function observeQueue() {
		const active = kiosk;
		if (!active || !stillCurrent()) return;
		const read = ++queueRead;
		try {
			const rows = await readKioskSales(active);
			if (!stillCurrent() || read !== queueRead) return;
			queued = {
				pending: rows.filter((row) => !row.review).length,
				review: rows.flatMap((row) =>
					row.review
						? [
								{
									id: row.sale.id,
									customerName: row.sale.customerName?.trim() || 'Pelanggan',
									payment: row.sale.payment,
									total: roundMoney(
										row.sale.lines.reduce((sum, line) => sum + line.unitPrice * line.qty, 0)
									),
									message: row.review
								}
							]
						: []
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
					const result = await refreshKioskSnapshot();
					if (!stillCurrent()) return;
					kiosk = result;
				} catch (cause) {
					if (!stillCurrent()) return;
					if (!isKioskTransportError(cause)) throw cause;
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
				void observeQueue();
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
					const live = await refreshKioskSnapshot();
					if (!stillCurrent()) return;
					if (live?.branch === kiosk.branch && live.userId === kiosk.userId) offline = false;
				} catch {
					// Keep the offline state until the scoped session is confirmed again.
				}
			}
			if (!storageReady && navigator.onLine) await prepareStorage();
			await observeQueue();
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
		const readQueue = () => void observeQueue();
		const timer = setInterval(refresh, 15_000);
		window.addEventListener('online', refresh);
		window.addEventListener('offline', disconnected);
		window.addEventListener('kiosk-outbox-changed', readQueue);
		window.addEventListener('kiosk-outbox-observed', readQueue);
		navigator.serviceWorker?.addEventListener('controllerchange', refresh);
		void identify();
		return () => {
			disposed = true;
			clearInterval(timer);
			window.removeEventListener('online', refresh);
			window.removeEventListener('offline', disconnected);
			window.removeEventListener('kiosk-outbox-changed', readQueue);
			window.removeEventListener('kiosk-outbox-observed', readQueue);
			navigator.serviceWorker?.removeEventListener('controllerchange', refresh);
		};
	});
</script>

{#if ready}
	{@render children()}
{:else}
	<div class="page-content mx-auto w-full max-w-lg px-4 py-8">
		{#if failureMessage}
			<PosStatusCard
				icon={TriangleAlert}
				tone="attention"
				title="Kasir belum tersedia"
				description={failureMessage}
			>
				<div class="mt-3 flex flex-wrap gap-2">
					<button
						type="button"
						class="rounded-lg bg-white px-3 py-2 text-sm font-semibold ring-1 ring-slate-200"
						onclick={identify}>Coba lagi</button
					>
					<a
						href="/login"
						class="rounded-lg px-3 py-2 text-sm font-semibold underline underline-offset-4"
						>Masuk kembali</a
					>
				</div>
			</PosStatusCard>
		{:else}
			<PosStatusCard icon={LoaderCircle} title="Menyiapkan kasir…" />
		{/if}
	</div>
{/if}
