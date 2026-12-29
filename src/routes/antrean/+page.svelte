<script lang="ts">
	import PageHeader from '$lib/components/shared/PageHeader.svelte';
	import { onMount, untrack } from 'svelte';
	import { page } from '$app/state';
	import { fly } from 'svelte/transition';
	import { cubicOut } from 'svelte/easing';
	import { createOrderQueueState } from '$lib/stores/orderQueueState.svelte';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import ClipboardList from '@lucide/svelte/icons/clipboard-list';
	import Search from '@lucide/svelte/icons/search';
	import X from '@lucide/svelte/icons/x';
	import type { UiOrder } from '$lib/utils/orderQueueCards';
	import WebOrdersPanel from '$lib/components/antrean/WebOrdersPanel.svelte';
	import { webOrders } from '$lib/stores/webOrders.svelte';
	import QueueTabs from '$lib/components/antrean/QueueTabs.svelte';
	import OrderCard from '$lib/components/antrean/OrderCard.svelte';
	import OrderDetailDialog from '$lib/components/antrean/OrderDetailDialog.svelte';
	import { getOfflineSessionRevision, hasManagedCashierSession } from '$lib/auth/offlineSession';
	import { readKioskOfflineSession } from '$lib/auth/kioskOfflineSession';
	import { refreshKioskSnapshot } from '$lib/services/kioskOfflineReadiness';
	import { isKioskTransportError } from '$lib/services/kioskPosSession';
	import { clearUserRole } from '$lib/stores/userRole.svelte';
	import { requireAuth } from '$lib/utils/authGuard';

	const s = createOrderQueueState(
		untrack(() => (page.url.searchParams.get('tab') === 'processing' ? 'processing' : 'pending'))
	);
	let checkingSession = $state(true);
	const webCount = $derived(
		s.kioskOnly || !s.started ? 0 : (webOrders.current?.orders.length ?? 0)
	);
	const incomingCount = $derived((s.tabCounts?.pending ?? 0) + webCount);
	const unfinishedCount = $derived(s.pendingCount + webCount);
	let selectedKey = $state<string | null>(null);
	let now = $state<Date | null>(null);
	let searchOpen = $state(false);
	let searchInput: HTMLInputElement | undefined = $state();
	const selectedCard = $derived(s.items.find((card) => card.idempotency_key === selectedKey));
	const headerSubtitle = $derived(
		s.countSource === 'unknown'
			? 'Jumlah antrean belum diketahui'
			: s.countSource === 'cached'
				? s.kioskOnly
					? `${s.pendingCount} pesanan belum selesai di daftar ini`
					: `${s.pendingCount} pesanan belum selesai tersimpan di perangkat ini`
				: unfinishedCount > 0
					? `${unfinishedCount} pesanan belum selesai`
					: 'Semua pesanan beres'
	);
	const headerNote = $derived(
		s.countSource === 'cached' && !s.kioskOnly
			? 'Data offline atau belum terkonfirmasi server'
			: undefined
	);

	/**
	 * Buka/tutup pencarian. Menutup = selesai mencari: kata kunci ikut
	 * dihapus agar daftar kembali penuh.
	 */
	function toggleSearch(force?: boolean) {
		const next = force ?? !searchOpen;
		searchOpen = next;
		if (!next) s.searchKeyword = '';
	}

	$effect(() => {
		if (searchOpen) {
			const timer = window.setTimeout(() => searchInput?.focus(), 60);
			return () => window.clearTimeout(timer);
		}
	});

	onMount(() => {
		let mounted = true;
		async function startQueue() {
			try {
				if (hasManagedCashierSession()) {
					const revision = getOfflineSessionRevision();
					const kiosk = navigator.onLine
						? await refreshKioskSnapshot().catch((error: unknown) =>
								isKioskTransportError(error) ? readKioskOfflineSession() : null
							)
						: readKioskOfflineSession();
					if (!mounted || revision !== getOfflineSessionRevision()) return;
					if (kiosk && !kiosk.pairedWebSession) {
						clearUserRole();
						s.start(kiosk);
						return;
					}
					if (!kiosk && !(await requireAuth())) return;
				}
				if (mounted) s.start();
			} finally {
				if (mounted) checkingSession = false;
			}
		}
		void startQueue();
		now = new Date();
		const clock = window.setInterval(() => (now = new Date()), 60_000);
		return () => {
			mounted = false;
			window.clearInterval(clock);
			s.dispose();
		};
	});

	function isSyncing(card: UiOrder): boolean {
		return Boolean(s.syncing[card.idempotency_key]);
	}
</script>

<svelte:window
	onkeydown={(event) => {
		// Tutup panel cari bila dialog detail tidak terbuka.
		if (event.key === 'Escape' && searchOpen && !selectedCard) toggleSearch(false);
	}}
/>

<div class="bg-canvas flex min-h-[calc(100dvh-64px)] w-full flex-col">
	<PageHeader title="Antrean Pesanan" subtitle={headerSubtitle} note={headerNote}>
		{#if s.kioskOnly}
			<a
				href="/pos"
				class="mb-2 inline-flex min-h-11 items-center rounded-full border border-white/40 px-4 text-sm font-bold text-white transition-transform duration-200 active:scale-[0.98]"
				>Kembali ke Kasir</a
			>
		{/if}
		<div
			class="queue-controls relative z-10 mx-auto grid w-full max-w-5xl items-center justify-center gap-2 max-[379px]:-mx-3 max-[379px]:w-[calc(100%+1.5rem)]"
		>
			<button
				type="button"
				class="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full border border-white/40 bg-white/25 text-white shadow-xs backdrop-blur-xl transition-all hover:bg-white/40 active:scale-95"
				data-preserve-search
				disabled={!s.started}
				onclick={() => {
					if (!s.kioskOnly) webOrders.current?.refresh();
					void s.load(s.activeTab);
				}}
				aria-label="Muat ulang Antrean"
			>
				<RefreshCw class="h-4.5 w-4.5 stroke-[2.2]" />
			</button>

			<QueueTabs
				activeTab={s.activeTab}
				started={s.started}
				{incomingCount}
				tabCounts={s.tabCounts}
				tabCountsCached={s.tabCountsCached}
				onSelect={(tab) => {
					if (tab === 'pending' && !s.kioskOnly) webOrders.current?.refresh();
					void s.setTab(tab);
				}}
			/>
			<!-- Tombol cari: ganti spacer penyeimbang agar pil tetap tengah -->
			<button
				type="button"
				class="relative flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full border border-white/40 bg-white/25 text-white shadow-xs backdrop-blur-xl transition-all hover:bg-white/40 active:scale-95"
				onmousedown={(e) => e.preventDefault()}
				onclick={() => toggleSearch()}
				aria-label="Cari pesanan"
				aria-expanded={searchOpen}
			>
				<Search class="h-4.5 w-4.5 stroke-[2.2]" />
			</button>
		</div>
	</PageHeader>

	<main
		class="relative z-20 mx-auto w-full max-w-5xl flex-1 px-4 pt-4 pb-24 md:px-6"
		aria-live="polite"
	>
		{#if searchOpen}
			<!-- Kartu cari inline: ikut alur layout, tak pernah menutupi daftar -->
			<div
				class="mb-3 rounded-[24px] border border-white/60 bg-white/90 p-3 shadow-xl"
				role="search"
				aria-label="Cari pesanan"
				transition:fly={{ y: -28, duration: 260, easing: cubicOut }}
				onfocusout={(e) => {
					// Fokus pindah ke luar kartu (ketuk daftar/luar) = selesai mencari.
					const next = e.relatedTarget as
						(Node & { closest?: (selector: string) => Element | null }) | null;
					if (next && e.currentTarget.contains(next)) return;
					if (next && typeof next.closest === 'function' && next.closest('[data-preserve-search]'))
						return;
					toggleSearch(false);
				}}
			>
				<div class="relative">
					<Search
						class="pointer-events-none absolute top-1/2 left-4 h-4 w-4 -translate-y-1/2 text-pink-400"
					/>
					<input
						type="search"
						placeholder="Cari nama / nomor, misal 001 haura..."
						aria-label="Cari pesanan berdasarkan nama, nomor, atau gabungan keduanya"
						value={s.searchKeyword}
						oninput={(e) => (s.searchKeyword = e.currentTarget.value)}
						onkeydown={(e) => {
							if (e.key === 'Escape') toggleSearch(false);
						}}
						bind:this={searchInput}
						class="cari-antrean w-full rounded-2xl bg-slate-50/70 py-3 pr-11 pl-11 text-sm font-medium text-slate-800 outline-none placeholder:text-slate-400 focus:bg-white focus:ring-2 focus:ring-pink-200"
					/>
					{#if s.searchKeyword}
						<button
							type="button"
							aria-label="Bersihkan pencarian"
							onclick={() => {
								s.searchKeyword = '';
								searchInput?.focus();
							}}
							class="absolute top-1/2 right-3 flex h-8 w-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-slate-400 hover:bg-pink-50 hover:text-pink-700"
						>
							<X class="h-4 w-4" />
						</button>
					{/if}
				</div>
				{#if s.searchKeyword.trim()}
					<p class="px-3 py-2 text-xs text-slate-500">
						{s.filteredItems.length > 0
							? `${s.filteredItems.length} pesanan cocok dengan “${s.searchKeyword.trim()}”.`
							: `Tidak ada yang cocok dengan “${s.searchKeyword.trim()}”.`}
					</p>
				{:else}
					<p class="px-3 py-2 text-xs text-slate-400">
						Ketik nama, nomor, atau gabung misal 001 haura
					</p>
				{/if}
			</div>
		{/if}
		{#if s.productionWarning}
			<p class="mb-3 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-900">
				{s.productionWarning}
			</p>
		{/if}
		{#if s.pendingStatusCount > 0 || s.pendingStatusCount < 0 || s.statusSyncMessage}
			<section
				class="mb-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
				aria-label="Pemulihan status pesanan"
			>
				{#if s.pendingStatusCount > 0}
					<p class="font-bold">Ada {s.pendingStatusCount} perubahan status belum tersinkron.</p>
				{/if}
				{#if s.pendingStatusCount < 0 || s.countSource === 'unknown'}
					<p>Jumlah antrean belum diketahui</p>
				{/if}
				{#if s.statusSyncMessage}
					<p class="mt-1">{s.statusSyncMessage}</p>
				{/if}
				<button
					type="button"
					aria-label="Sinkronkan ulang status pesanan"
					disabled={!s.isOnline || s.statusSyncing}
					onclick={() => s.retryStatusSync()}
					class="mt-2 min-h-[44px] rounded-full bg-amber-800 px-4 font-bold text-white disabled:opacity-50"
				>
					{s.statusSyncing ? 'Menyinkronkan status' : 'Sinkronkan status'}
				</button>
			</section>
		{/if}
		{#if s.kioskOnly && s.activeTab === 'pending'}
			<p class="mb-3 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-900">
				Sesi kasir terbatas. Pesanan situs pelanggan tersedia setelah masuk ke sesi web.
			</p>
		{:else if s.started && !s.kioskOnly}
			<WebOrdersPanel
				active={s.activeTab === 'pending'}
				onAccepted={() => s.setTab('processing')}
			/>
		{/if}
		{#if s.error}
			<div
				class="mb-3 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-medium text-rose-700"
			>
				{s.error}
			</div>
		{/if}
		{#if (checkingSession || s.loading) && s.items.length === 0}
			<div class="space-y-3">
				{#each [1, 2, 3] as i (i)}
					<div class="animate-pulse rounded-[24px] border border-white/60 bg-white/80 p-4 md:p-5">
						<div class="h-4 w-1/3 rounded-full bg-slate-200"></div>
						<div class="mt-3 h-3 w-2/3 rounded-full bg-slate-100"></div>
						<div class="mt-2 h-3 w-1/2 rounded-full bg-slate-100"></div>
					</div>
				{/each}
			</div>
		{:else if s.filteredItems.length === 0 && (s.activeTab !== 'pending' || !webCount)}
			{#if s.searchKeyword.trim() && s.items.length > 0}
				<div
					class="flex flex-col items-center justify-center rounded-[24px] border border-dashed border-pink-200/80 bg-white/80 px-6 py-14 text-center"
				>
					<Search class="mb-3 h-10 w-10 text-pink-300" />
					<div class="text-base font-extrabold text-slate-800">Tidak ada yang cocok</div>
					<div class="mt-1 max-w-xs text-xs text-slate-500">
						Tidak ada pesanan dengan nama atau nomor “{s.searchKeyword.trim()}” di daftar yang
						dimuat.
					</div>
					{#if s.hasMore}
						<div class="mt-2 text-xs font-semibold text-slate-500">
							Muat lebih banyak untuk mencari pada pesanan berikutnya.
						</div>
					{/if}
					<button
						type="button"
						onclick={() => toggleSearch(false)}
						class="mt-4 min-h-[44px] cursor-pointer rounded-full bg-gradient-to-r from-pink-600 to-rose-500 px-6 text-sm font-bold text-white shadow-md transition-all active:scale-95"
					>
						Hapus pencarian
					</button>
				</div>
			{:else if s.activeTab === 'pending'}
				{#if !s.error && !s.kioskOnly && !webOrders.current?.unavailable && !webOrders.current?.message}
					<div class="flex flex-col items-center gap-3 px-6 py-12 text-center md:py-16">
						<ClipboardList class="h-9 w-9 text-pink-500" aria-hidden="true" />
						<p class="text-sm font-semibold text-slate-600">Belum ada pesanan masuk</p>
					</div>
				{/if}
			{:else}
				<div
					class="flex flex-col items-center justify-center rounded-[24px] border border-dashed border-pink-200/80 bg-white/80 px-6 py-14 text-center"
				>
					<ClipboardList class="mb-3 h-10 w-10 text-pink-300" />
					<div class="text-base font-extrabold text-slate-800">
						{s.activeTab === 'processing' ? 'Belum ada yang diproses' : 'Belum ada yang selesai'}
					</div>
					<div class="mt-1 max-w-xs text-xs text-slate-500">
						{s.activeTab === 'processing'
							? 'Pesanan yang sedang dibuat akan tampil di sini.'
							: 'Pesanan yang ditandai selesai akan tampil di sini.'}
					</div>
				</div>
			{/if}
		{:else}
			<div class="space-y-3">
				{#each s.filteredItems as card (card.idempotency_key)}
					<OrderCard
						{card}
						activeTab={s.activeTab}
						{now}
						kioskOnly={s.kioskOnly}
						syncing={isSyncing(card)}
						onStatus={(target) => s.setStatus(card, target)}
						onDetail={() => (selectedKey = card.idempotency_key)}
					/>
				{/each}
			</div>
		{/if}
		{#if s.productionBefore && s.isOnline}
			<button
				type="button"
				class="mx-auto mt-4 block min-h-11 rounded-full bg-white px-5 font-bold text-pink-700"
				disabled={s.loading}
				onclick={() => s.loadEarlierProduction()}>Muat pesanan koordinator sebelumnya</button
			>
		{/if}
		{#if s.hasMore}
			<button
				type="button"
				data-preserve-search
				disabled={s.loading}
				class="mx-auto mt-4 flex min-h-[44px] cursor-pointer items-center justify-center rounded-full border border-slate-200 bg-white px-6 text-sm font-bold text-slate-700 shadow-2xs transition-all active:scale-95 disabled:opacity-50"
				onclick={() => s.loadMore()}
			>
				{s.loading ? 'Memuat...' : 'Muat lebih banyak'}
			</button>
		{/if}
	</main>
</div>

<OrderDetailDialog
	card={selectedCard}
	open={Boolean(selectedCard) && s.activeTab === 'done'}
	onClose={() => (selectedKey = null)}
/>

<style>
	.queue-controls {
		grid-template-columns: 2.5rem calc((100% - 6rem) * 1.05) 2.5rem;
	}

	@media (min-width: 40rem) {
		.queue-controls {
			grid-template-columns: 2.5rem min(25.2rem, calc((100% - 6rem) * 1.05)) 2.5rem;
		}
	}

	/* Satu tombol hapus kustom; sembunyikan bawaan browser agar tak ganda. */
	.cari-antrean::-webkit-search-cancel-button {
		display: none;
	}
</style>
