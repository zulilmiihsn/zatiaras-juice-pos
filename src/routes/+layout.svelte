<script lang="ts">
	import { isOwnerRole, isKasirRole, isStaffRole, isPemilikRole } from '$lib/utils/roles';
	import { webOrders } from '$lib/stores/webOrders.svelte';
	import '../app.css';
	import AppNav from '$lib/components/shared/AppNav.svelte';
	import PwaUpdateBanner from '$lib/components/shared/PwaUpdateBanner.svelte';
	import { page } from '$app/state';
	import { browser } from '$app/environment';
	import { onMount, onDestroy, untrack, type Snippet } from 'svelte';
	import { afterNavigate, goto, invalidateAll, onNavigate } from '$app/navigation';
	import { clearUserRole, userRole, userProfile } from '$lib/stores/userRole.svelte';
	import { transactionService } from '$lib/services/transactionService';
	import PinModal from '$lib/components/shared/PinModal.svelte';
	import {
		securitySettings,
		setSecuritySettings,
		pinAccess
	} from '$lib/stores/securitySettings.svelte';
	import { selectedBranch } from '$lib/stores/selectedBranch.svelte';
	import { requireAuth } from '$lib/utils/authGuard';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import WifiOff from '@lucide/svelte/icons/wifi-off';
	import ToastNotification from '$lib/components/shared/ToastNotification.svelte';
	import { toastState, hideToast } from '$lib/stores/toastState.svelte';
	import { createLayoutState } from '$lib/stores/layoutState.svelte';
	import {
		verifyPagePin,
		hasPinAccess,
		pinAccessIdentity,
		refreshPinAccess,
		finishPinRequest
	} from '$lib/services/pinAccessService';
	import { refreshBus } from '$lib/utils/refreshBus';
	import PendingTransactionsSheet from '$lib/components/shared/PendingTransactionsSheet.svelte';
	import OrderNotificationBanner from '$lib/components/shared/OrderNotificationBanner.svelte';
	import { orderNotifications } from '$lib/stores/orderNotificationState.svelte';
	import {
		KIOSK_SNAPSHOT_UPDATE,
		startKioskContinuity,
		type KioskSnapshotUpdate
	} from '$lib/services/kioskOfflineReadiness';
	import OfflineSummaryView from '$lib/components/shared/OfflineSummaryView.svelte';
	import {
		getOfflineSessionRevision,
		hasManagedCashierSession,
		offlineSummaryPageForPath
	} from '$lib/auth/offlineSession';

	let { children }: { children: Snippet } = $props();

	const standaloneRoutes = ['/login', '/offline', '/offline/struk', '/unauthorized'];
	const posOwnsAuth = (path: string) => path === '/pos' || path === '/pos/bayar';
	const pageOwnsAuth = (path: string) =>
		posOwnsAuth(path) || (path === '/antrean' && hasManagedCashierSession());
	const layoutSt = createLayoutState(
		() => !standaloneRoutes.includes(page.url.pathname) && isStaffRole(userRole.value)
	);
	let showPendingTransactions = $state(false);
	// "Nanti" hanya menyembunyikan banner sampai muat ulang; mode "Muat ulang" tak bisa ditunda.
	onDestroy(() => layoutSt.dispose());

	// Resume private prefetch after a normal web login, not a scoped kiosk login.
	afterNavigate(({ from }) => {
		if (from?.url && standaloneRoutes.includes(from.url.pathname))
			layoutSt.schedulePrivatePrefetch();
	});

	// ── Navigasi & View Transitions ──────────────────────────────────────────
	onNavigate((navigation) => {
		if (!document.startViewTransition) return;

		return new Promise((resolve) => {
			try {
				const transition = document.startViewTransition(async () => {
					resolve();
					await navigation.complete;
				});
				transition.finished.catch(() => {});
			} catch {
				resolve();
			}
		});
	});

	// Turunan, bukan state yang disinkronkan lewat $effect: render SSR sudah benar sejak awal,
	// jadi halaman tanpa nav tidak sempat tampil bergeser selebar sidebar sebelum hidrasi.
	const noNavRoutes = [...standaloneRoutes, '/pos/bayar'];
	let sessionRevisionSignal = $state(0);
	let kioskNavInvalid = $state(false);
	onMount(() => {
		let revision: string | null = null;
		try {
			revision = getOfflineSessionRevision();
		} catch {
			/* Storage is unavailable. */
		}
		const storageChanged = () => {
			try {
				const next = getOfflineSessionRevision();
				if (revision !== next) {
					revision = next;
					clearUserRole();
					kioskNavInvalid = true;
				}
			} catch {
				kioskNavInvalid = true;
			}
			sessionRevisionSignal += 1;
		};
		const authChanged = () => {
			try {
				revision = getOfflineSessionRevision();
				kioskNavInvalid = false;
			} catch {
				kioskNavInvalid = true;
			}
			sessionRevisionSignal += 1;
		};
		const snapshotChanged = (event: Event) => {
			const update = (event as CustomEvent<KioskSnapshotUpdate>).detail;
			if (update?.state === 'invalid') kioskNavInvalid = true;
			else if (update?.state === 'live') kioskNavInvalid = false;
			sessionRevisionSignal += 1;
		};
		window.addEventListener('storage', storageChanged);
		window.addEventListener('auth-session-refreshed', authChanged);
		window.addEventListener(KIOSK_SNAPSHOT_UPDATE, snapshotChanged);
		return () => {
			window.removeEventListener('storage', storageChanged);
			window.removeEventListener('auth-session-refreshed', authChanged);
			window.removeEventListener(KIOSK_SNAPSHOT_UPDATE, snapshotChanged);
		};
	});
	const kioskOnlyNav = $derived.by(() => {
		void sessionRevisionSignal;
		if (
			!browser ||
			kioskNavInvalid ||
			userRole.value ||
			!(posOwnsAuth(page.url.pathname) || page.url.pathname === '/antrean')
		)
			return false;
		try {
			return hasManagedCashierSession();
		} catch {
			return false;
		}
	});
	const showNav = $derived(
		!(
			noNavRoutes.includes(page.url.pathname) ||
			page.url.pathname.startsWith('/pengaturan') ||
			((posOwnsAuth(page.url.pathname) || page.url.pathname === '/antrean') &&
				!userRole.value &&
				!kioskOnlyNav)
		)
	);

	// ── PIN Modal ─────────────────────────────────────────────────────────────
	let showPinModal = $state(false);
	let currentLockedPage = $state<'beranda' | 'laporan' | 'pengaturan' | 'catat'>('beranda');
	let pinRequiredForPage = false;
	let isLoadingSecuritySettings = false;
	let securityRefreshCounter = $state(0);
	let securityRequestGen = 0;
	let securityRefreshQueued = false;

	function settingsEqual(
		a: { lockedPages: string[] | null; pinConfigured?: boolean } | null,
		b: { lockedPages: string[] | null; pinConfigured?: boolean } | null
	): boolean {
		if (a === b) return true;
		if (!a || !b) return false;
		if (Boolean(a.pinConfigured) !== Boolean(b.pinConfigured)) return false;
		const al = a.lockedPages ?? [];
		const bl = b.lockedPages ?? [];
		return al.length === bl.length && al.every((v, i) => v === bl[i]);
	}

	async function loadKasirSecuritySettings() {
		// Identitas sesi penuh: perubahan apa pun menginvalidasi request lama.
		const identityAtStart = securityIdentity();
		if (isLoadingSecuritySettings) {
			// Jangan hilangkan refresh cabang baru: antrekan lalu mulai sesudah in-flight.
			securityRefreshQueued = true;
			return;
		}
		isLoadingSecuritySettings = true;
		const gen = ++securityRequestGen;
		try {
			const data = (await transactionService.getOne('pengaturan')) as {
				halaman_terkunci?: string[];
				pinConfigured?: boolean;
			} | null;
			// Buang hasil basi sesi/cabang lain; antrekan refresh identitas terbaru.
			if (gen !== securityRequestGen || securityIdentity() !== identityAtStart) {
				securityRefreshQueued = true;
				return;
			}
			if (data) {
				const isConfigured = data.pinConfigured === true;
				const next = {
					lockedPages: isConfigured ? data.halaman_terkunci || [] : [],
					pinConfigured: isConfigured
				};
				if (!settingsEqual(securitySettings.value, next)) setSecuritySettings(next);
			}
		} catch {
			// no-op
		} finally {
			if (gen === securityRequestGen) isLoadingSecuritySettings = false;
			if (securityRefreshQueued) {
				securityRefreshQueued = false;
				void loadKasirSecuritySettings();
			}
		}
	}

	function securityIdentity(): string {
		const profile = userProfile.value as { username?: unknown; id?: unknown } | null;
		const user =
			typeof profile?.username === 'string'
				? profile.username
				: typeof profile?.id === 'string'
					? profile.id
					: '';
		return `${userRole.value || ''}|${selectedBranch.value || ''}|${user}`;
	}

	function mapLockedNameToPath(name: string): string {
		if (!name) return '';
		const lowered = name.toLowerCase();
		if (lowered === 'beranda' || lowered === 'home') return '/';
		return `/${lowered}`;
	}

	// $derived hanya memberi tahu efek saat nilainya berubah. Membaca identitas langsung di efek
	// membuatnya berjalan ulang setiap objek profil diganti dengan isi yang sama, sehingga GET status
	// PIN terkirim dua kali setelah muat penuh. Yang menentukan hanya identitas dan path.
	const pinIdentity = $derived(pinAccessIdentity());
	const pagePath = $derived(page.url.pathname);
	const offlineSummaryView = $derived(
		layoutSt.isOffline ? offlineSummaryPageForPath(pagePath) : null
	);

	$effect(() => {
		if (!browser) return;
		const path = pagePath;
		const identity = pinIdentity;
		const request = untrack(() => pinAccess.request);
		if (request && (request.identity !== identity || request.path !== path)) {
			untrack(() => finishPinRequest(false));
		}
		if (identity && !standaloneRoutes.includes(path)) {
			untrack(() => void refreshPinAccess());
		}
	});

	// Effect fetch: hanya identitas sesi/role/cabang + sinyal refresh eksplisit.
	// Sengaja TIDAK membaca securitySettings.value agar tulis store tidak memicu fetch lagi.
	$effect(() => {
		if (!browser) return;
		const role = userRole.value;
		const branch = selectedBranch.value;
		const sessionUser = (userProfile.value as { username?: unknown } | null)?.username ?? '';
		void sessionUser;
		void securityRefreshCounter;
		if (isKasirRole(role) && branch) {
			void loadKasirSecuritySettings();
		}
	});

	// Effect tampilan: baca settings + path tanpa fetch.
	$effect(() => {
		const currentUserRole = userRole.value;
		const currentSecuritySettings = securitySettings.value;
		const currentPath = page.url.pathname;
		const isPinConfigured = currentSecuritySettings?.pinConfigured === true;
		const lockedPage = isPinConfigured
			? currentSecuritySettings?.lockedPages?.find((lockedPageName) => {
					// The settings landing page is navigation; order history is an operational read.
					// Keep the PIN on configuration pages without blocking cashier order lookup.
					if (
						lockedPageName.toLowerCase() === 'pengaturan' &&
						['/pengaturan', '/pengaturan/riwayat', '/pengaturan/kasir/riwayat'].includes(
							currentPath
						)
					)
						return false;
					const fullLockedPath = mapLockedNameToPath(lockedPageName);
					if (!fullLockedPath) return false;
					if (fullLockedPath === '/') return currentPath === '/';
					return currentPath === fullLockedPath || currentPath.startsWith(fullLockedPath + '/');
				})
			: null;
		const normalizedLockedPage = lockedPage?.toLowerCase();
		const isCurrentPageLocked = Boolean(lockedPage);
		pinRequiredForPage = isCurrentPageLocked;
		const requestedPage = pinAccess.request?.page;
		if (isKasirRole(currentUserRole) && (isCurrentPageLocked || requestedPage) && !hasPinAccess()) {
			currentLockedPage =
				requestedPage ??
				(normalizedLockedPage === 'home'
					? 'beranda'
					: (normalizedLockedPage as typeof currentLockedPage));
			showPinModal = true;
		} else {
			showPinModal = false;
		}
	});

	async function handlePinSuccess() {
		showPinModal = false;
		finishPinRequest(true);
		securityRefreshCounter++;
		await invalidateAll();
		refreshBus.emit('dashboard');
		if (browser) {
			window.dispatchEvent(
				new CustomEvent('page-unlocked', { detail: { page: currentLockedPage } })
			);
		}
	}

	function handlePinError(_detail: { message: string }) {}

	function handlePinClose() {
		showPinModal = false;
		finishPinRequest(false);
		if (pinRequiredForPage && !hasPinAccess()) {
			goto('/pos');
		}
	}

	$effect(() => {
		const path = page.url.pathname;
		const accessible = !showPinModal;
		if (browser) untrack(() => orderNotifications.setPage(path, accessible));
	});

	const notificationsEnabled = $derived(
		isStaffRole(userRole.value) && !standaloneRoutes.includes(page.url.pathname)
	);
	$effect(() => {
		if (!browser || !notificationsEnabled) return;
		return untrack(() => orderNotifications.start());
	});

	onMount(layoutSt.trackConnection);
	// Session refreshes replace the profile object. Keep the loaded queue until its owner changes.
	const webQueueIdentity = $derived.by(() => {
		const role = userRole.value;
		if (!notificationsEnabled || (!isKasirRole(role) && !isPemilikRole(role))) return null;
		const profile = userProfile.value as { id?: string; username?: string } | null;
		const user = profile?.id || profile?.username;
		const branch = selectedBranch.value;
		return user && branch ? JSON.stringify([role, branch, user]) : null;
	});

	$effect(() => {
		const identity = webQueueIdentity;
		if (identity) return untrack(() => webOrders.start(identity));
	});

	onMount(startKioskContinuity);

	onMount(async () => {
		await layoutSt.setupPwa();
		if (
			!standaloneRoutes.includes(page.url.pathname) &&
			!pageOwnsAuth(page.url.pathname) &&
			!(await requireAuth())
		)
			return;
		layoutSt.setupWindowListeners();
	});
</script>

<PwaUpdateBanner
	available={layoutSt.pwaUpdateAvailable}
	reloadRequired={layoutSt.pwaReloadRequired}
	updating={layoutSt.pwaUpdating}
	delayed={layoutSt.pwaUpdateDelayed}
	withNav={showNav}
	onUpdate={layoutSt.updatePwa}
/>

<OrderNotificationBanner withNav={showNav} />

{#if layoutSt.pendingCount > 0}
	<!-- md+: ditempel di kiri bawah (di kanan sidebar) agar tidak menutupi tombol Bayar keranjang samping -->
	<div
		class="animate-fade-in z-sheet fixed right-3 bottom-3 left-3 mx-auto flex max-w-xl items-center gap-3 rounded-lg border border-slate-700 bg-[#282423] px-4 py-3 text-white shadow-xl md:right-auto md:left-[calc(var(--app-nav-width)+0.75rem)] md:mx-0 md:w-96 lg:w-md"
		data-testid="pending-transaction-banner"
	>
		{#if layoutSt.isOffline}
			<WifiOff class="h-5 w-5 shrink-0 text-amber-300" />
		{:else}
			<RefreshCw
				class="h-5 w-5 shrink-0 text-[#e6a8b7] {layoutSt.isPendingSyncing ? 'animate-spin' : ''}"
			/>
		{/if}
		<div class="min-w-0 flex-1">
			<div class="text-sm font-bold">{layoutSt.pendingCount} transaksi belum tersinkron</div>
			<div class="text-xs text-slate-300">
				{layoutSt.isOffline
					? 'Menunggu koneksi internet'
					: layoutSt.pendingFailedCount > 0
						? `${layoutSt.pendingFailedCount} transaksi perlu dicoba ulang`
						: layoutSt.isPendingSyncing
							? 'Sedang mengirim transaksi'
							: 'Siap dikirim'}
			</div>
		</div>
		<div class="flex shrink-0 gap-2">
			<button
				type="button"
				class="rounded-lg border border-slate-500 px-3 py-2 text-xs font-bold text-white transition-transform duration-200 active:scale-[0.98]"
				onclick={() => (showPendingTransactions = true)}
			>
				Detail
			</button>
			<button
				type="button"
				class="rounded-lg bg-white px-3 py-2 text-xs font-bold text-slate-900 transition-transform duration-200 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
				disabled={layoutSt.isOffline || layoutSt.isPendingSyncing}
				onclick={layoutSt.retryPendingTransactions}
			>
				{layoutSt.isPendingSyncing ? 'Mengirim' : 'Sinkronkan'}
			</button>
		</div>
	</div>
{/if}

<PendingTransactionsSheet
	open={showPendingTransactions}
	transactions={layoutSt.pendingTransactions}
	isOffline={layoutSt.isOffline}
	isSyncing={layoutSt.isPendingSyncing}
	canRemove={isOwnerRole(userRole.value)}
	onClose={() => (showPendingTransactions = false)}
	onRetry={layoutSt.retryOnePendingTransaction}
	onRetryAll={layoutSt.retryPendingTransactions}
	onRemove={layoutSt.removeOnePendingTransaction}
/>

<ToastNotification
	bind:show={toastState.show}
	message={toastState.message}
	type={toastState.type}
	duration={toastState.duration}
	position={toastState.position}
	onDismiss={hideToast}
/>

{#snippet content()}
	{#if offlineSummaryView}
		{#key offlineSummaryView}<OfflineSummaryView view={offlineSummaryView} />{/key}
	{:else}
		{@render children()}
	{/if}
{/snippet}

{#if !offlineSummaryView}
	<PinModal
		bind:show={showPinModal}
		title={pinAccess.request ? 'Verifikasi Aksi' : 'Akses Terkunci'}
		subtitle={pinAccess.request
			? 'Masukkan PIN untuk melanjutkan'
			: 'Masukkan PIN untuk mengakses halaman ini'}
		onVerify={(pin) => verifyPagePin(pin, currentLockedPage)}
		onSuccess={handlePinSuccess}
		onError={handlePinError}
		onClose={handlePinClose}
	/>
{/if}

{#if showNav}
	<div class="page-transition bg-canvas flex min-h-dvh flex-col">
		<!-- Tanpa overflow-y-auto: container ini tidak pernah overflow
			(min-h induk tak terbatas) sehingga ia menjadi scroll container mati yang
			mematahkan position:sticky turunan (sticky mengacu padanya, bukan viewport). -->
		<div class="min-h-0 flex-1 pl-(--app-nav-width)">
			{@render content()}
		</div>
		<AppNav cashierOnly={kioskOnlyNav} />
	</div>
{:else}
	<div class="page-transition bg-canvas flex min-h-dvh flex-col">
		<div class="min-h-0 flex-1">
			{@render content()}
		</div>
	</div>
{/if}

<svelte:head>
	<meta
		name="viewport"
		content="width=device-width, initial-scale=1, maximum-scale=5, minimum-scale=1"
	/>
	<title>ZatiarasPOS</title>
</svelte:head>

<style>
	:global(html) {
		touch-action: manipulation;
		-webkit-text-size-adjust: 100%;
		-ms-text-size-adjust: 100%;
	}
	:global(body) {
		touch-action: manipulation;
		-webkit-touch-callout: none;
	}
</style>
