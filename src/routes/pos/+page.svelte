<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import LowStockAlertBanner from '$lib/components/shared/LowStockAlertBanner.svelte';
	import PageHeader from '$lib/components/shared/PageHeader.svelte';
	import ProductGrid from '$lib/components/pos/ProductGrid.svelte';
	import CustomItemModal from '$lib/components/pos/CustomItemModal.svelte';
	import CartPreview from '$lib/components/pos/CartPreview.svelte';
	import { posGridView } from '$lib/stores/posGridView.svelte';
	import { stockPolicyState } from '$lib/stores/stockPolicyState.svelte';
	import { formatRupiah } from '$lib/utils/currency';
	import Plus from '@lucide/svelte/icons/plus';
	import Search from '@lucide/svelte/icons/search';
	import LayoutGrid from '@lucide/svelte/icons/layout-grid';
	import LayoutList from '@lucide/svelte/icons/layout-list';
	import { createPosPageState } from '$lib/stores/posPageState.svelte';

	import PosCartPanel from '$lib/components/pos/PosCartPanel.svelte';
	import PosCartSheet from '$lib/components/pos/PosCartSheet.svelte';
	import PosProductSheet from '$lib/components/pos/PosProductSheet.svelte';
	import PosStatusCard from '$lib/components/pos/PosStatusCard.svelte';
	import { fly } from 'svelte/transition';
	import { cubicOut } from 'svelte/easing';
	import WifiOff from '@lucide/svelte/icons/wifi-off';
	import Clock3 from '@lucide/svelte/icons/clock-3';
	import TriangleAlert from '@lucide/svelte/icons/triangle-alert';

	const s = createPosPageState();
	let statusMinimized = $state(false);
	const hasKioskStatus = $derived(
		Boolean(
			s.kioskOffline ||
			s.kioskQueue?.pending ||
			s.kioskQueue?.review.length ||
			s.pendingKioskPayment
		)
	);
	const statusNeedsAttention = $derived(
		Boolean(
			(s.kioskOffline && !s.canQueueKiosk) || s.kioskQueue?.review.length || s.pendingKioskPayment
		)
	);
	const statusCount = $derived(
		(s.kioskOffline ? 1 : 0) +
			(s.kioskQueue?.pending ? 1 : 0) +
			(s.kioskQueue?.review.length ? 1 : 0) +
			(s.pendingKioskPayment ? 1 : 0)
	);
	onMount(s.mount);
	onDestroy(s.destroy);
</script>

<!-- Satu kolom di HP; md+ katalog di kiri dan keranjang menempel di tepi kanan sebagai kolom samping -->
<div class="bg-canvas flex w-full max-w-full flex-col overflow-x-clip md:flex-row md:items-start">
	<main
		aria-label="Kasir POS"
		class="page-content flex min-h-[calc(100dvh-64px)] w-full max-w-full min-w-0 flex-col overflow-x-clip pb-32 md:min-h-dvh md:flex-1 md:pb-12"
	>
		<!-- Sticky kasir: search + kategori tetap di atas saat katalog digulir -->
		<div class="bg-canvas sticky top-0 z-10 w-full">
			<PageHeader variant="compact">
				<!-- Search Bar & View Mode Toggle (Glass Pills on the Wave) -->
				<div class="flex w-full items-center gap-2.5">
					<div class="relative flex-1">
						<span class="absolute inset-y-0 left-0 flex items-center pl-4 text-slate-400">
							<Search class="h-4.5 w-4.5" />
						</span>
						<input
							class="w-full rounded-full border border-white/80 bg-white/95 py-2.5 pr-4 pl-11 text-sm text-slate-900 shadow-md backdrop-blur-md transition-all duration-200 outline-none placeholder:text-slate-400 focus:border-pink-500 focus:ring-4 focus:ring-pink-500/20 md:text-base"
							type="text"
							aria-label="Cari menu jus buah atau tambahan"
							placeholder="Cari menu jus buah, tambahan..."
							value={s.search}
							autocomplete="off"
							oninput={(e) => s.handleSearchInput((e.target as HTMLInputElement).value)}
						/>
					</div>

					<a
						href="/antrean?tab=processing"
						class="flex h-11 shrink-0 items-center rounded-full bg-white px-3 text-sm font-bold text-pink-700 shadow-sm transition-transform duration-200 active:scale-[0.98]"
						>Antrean</a
					>
					<!-- Button Toggle Tampilan Grid / List -->
					<button
						type="button"
						aria-label={posGridView.value ? 'Ganti ke Tampilan List' : 'Ganti ke Tampilan Grid'}
						title={posGridView.value ? 'Ganti ke Tampilan List' : 'Ganti ke Tampilan Grid'}
						class="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full border border-white/80 bg-white/95 text-slate-700 shadow-md backdrop-blur-md transition-all duration-200 hover:bg-white hover:text-pink-600 active:scale-95"
						onclick={() => posGridView.toggle()}
					>
						{#if posGridView.value}
							<LayoutGrid class="h-5 w-5 stroke-[2.2] text-pink-600" />
						{:else}
							<LayoutList class="h-5 w-5 stroke-[2.2] text-slate-700" />
						{/if}
					</button>
				</div>
			</PageHeader>

			<!-- Category Filter Pills -->
			<div class="flex gap-2.5 overflow-x-auto px-4 pt-4 pb-3 md:px-5">
				<button
					class="min-h-[44px] min-w-[88px] shrink-0 cursor-pointer rounded-full border px-5 py-2.5 text-sm font-bold transition-colors duration-150 {s.selectedCategory ===
					'all'
						? 'border-pink-200/80 bg-gradient-to-r from-pink-500 to-rose-400 text-white shadow-sm shadow-pink-500/15'
						: 'border-slate-200/80 bg-white text-slate-700 shadow-2xs hover:border-pink-200 hover:text-pink-600'}"
					type="button"
					onclick={s.handleSelectCategoryAll}>Semua</button
				>
				{#if (s.categories ?? []).length === 0 && s.pos.isLoadingProducts}
					{#each Array(4) as _, i (i)}
						<div
							class="pos-skeleton-pulse h-[44px] min-w-[96px] shrink-0 rounded-full bg-white/80"
						></div>
					{/each}
				{:else if (s.categories ?? []).length === 0 && !s.kiosk}
					<!-- Button Custom Item di samping 'Semua' jika tidak ada kategori -->
					<button
						class="flex min-h-[44px] min-w-[48px] shrink-0 cursor-pointer items-center justify-center rounded-full bg-gradient-to-r from-pink-500 to-rose-400 px-4 py-2.5 text-white shadow-sm shadow-pink-500/15 transition-colors duration-150"
						type="button"
						aria-label="Tambah item custom"
						onclick={s.handleShowCustomItemModal}
					>
						<Plus class="h-5 w-5 stroke-[2.5]" />
					</button>
				{:else}
					{#each s.categories ?? [] as c (c.id)}
						<button
							class="min-h-[44px] min-w-[96px] shrink-0 cursor-pointer rounded-full border px-5 py-2.5 text-sm font-bold transition-colors duration-150 {s.selectedCategory ===
							String(c.id)
								? 'border-pink-200/80 bg-gradient-to-r from-pink-500 to-rose-400 text-white shadow-sm shadow-pink-500/15'
								: 'border-slate-200/80 bg-white text-slate-700 shadow-2xs hover:border-pink-200 hover:text-pink-600'}"
							type="button"
							onclick={() => s.handleSelectCategory(c.id)}>{c.nama}</button
						>
					{/each}
					{#if !s.kiosk}
						<button
							class="flex min-h-[44px] min-w-[105px] shrink-0 cursor-pointer items-center gap-1.5 rounded-full bg-gradient-to-r from-pink-500 to-rose-400 px-5 py-2.5 text-sm font-bold text-white shadow-sm shadow-pink-500/15 transition-colors duration-150"
							type="button"
							onclick={s.handleShowCustomItemModal}
						>
							<Plus class="h-4.5 w-4.5 stroke-[2.5]" />
							<span>Kustom</span>
						</button>
					{/if}
				{/if}
			</div>
		</div>

		<div class="flex min-w-0 flex-1 flex-col">
			<ProductGrid
				posGridView={posGridView.value}
				isLoadingProducts={s.pos.isLoadingProducts}
				skeletonCount={s.skeletonCount}
				filteredProducts={s.filteredProducts}
				categories={s.categories}
				ingredients={s.pos.bahanData}
				recipes={s.pos.resepData}
				imageError={s.imageError}
				loadError={s.pos.posLoadError}
				strictStockMode={s.strictStockMode}
				onSelectProduct={s.handleOpenAddOnModal}
				onImgError={s.handleImgErrorId}
				onRetry={s.pos.retryLoadPOSData}
			/>
		</div>
		<!-- Low Stock Alert Banner -->
		{#if !stockPolicyState.ignored}
			<LowStockAlertBanner lowStockItems={s.lowStockIngredients} />
		{/if}
		<CustomItemModal bind:show={s.showCustomItemModal} onAdd={s.addCustomItemToCart} />

		<PosCartSheet {s} />

		<PosProductSheet {s} />
	</main>

	<PosCartPanel {s} />

	<CartPreview
		cart={s.cart.items}
		totalItems={s.totalItems}
		totalHarga={s.totalHarga}
		onOpenCart={s.openCartModal}
	/>

	{#if hasKioskStatus}
		{#if statusMinimized}
			<aside
				aria-label="Status kasir"
				class="z-fab pointer-events-none fixed bottom-[76px] left-3.5 md:bottom-5 md:left-[calc(var(--app-nav-width)+1.25rem)]"
				transition:fly={{ y: 12, duration: 180, easing: cubicOut }}
			>
				<button
					type="button"
					onclick={() => (statusMinimized = false)}
					class="pointer-events-auto flex min-h-11 cursor-pointer items-center gap-2 rounded-full border px-3.5 py-2 text-xs font-bold shadow-lg backdrop-blur-xl transition-transform active:scale-95 {statusNeedsAttention
						? 'border-amber-200/90 bg-amber-50/95 text-amber-950 ring-1 shadow-amber-950/10 ring-amber-500/20'
						: 'border-pink-200/90 bg-white/95 text-slate-800 ring-1 shadow-pink-950/10 ring-pink-500/15'}"
				>
					{#if statusNeedsAttention}
						<TriangleAlert class="size-4 text-amber-700" aria-hidden="true" />
					{:else if s.kioskOffline}
						<WifiOff class="size-4 text-pink-600" aria-hidden="true" />
					{:else}
						<Clock3 class="size-4 text-pink-600" aria-hidden="true" />
					{/if}
					<span>{s.kioskOffline ? 'Mode lokal' : 'Status kasir'}</span>
					{#if statusCount > 1}
						<span
							class="flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[10px] font-black text-white {statusNeedsAttention
								? 'bg-amber-600'
								: 'bg-pink-600'}"
						>
							{statusCount}
						</span>
					{/if}
				</button>
			</aside>
		{:else}
			<aside
				aria-label="Status kasir"
				class="z-fab pointer-events-none fixed inset-x-3.5 md:inset-x-auto md:bottom-5 md:left-[calc(var(--app-nav-width)+1.25rem)] md:w-full md:max-w-sm {s
					.cart.items.length > 0
					? 'bottom-[138px]'
					: 'bottom-[76px]'}"
				transition:fly={{ y: 16, duration: 200, easing: cubicOut }}
			>
				<div class="pointer-events-auto grid max-h-[45dvh] gap-2 overflow-y-auto">
					{#if s.kioskOffline}
						<PosStatusCard
							floating
							icon={WifiOff}
							tone={s.canQueueKiosk ? 'neutral' : 'attention'}
							title="Mode lokal"
							description={s.canQueueKiosk
								? 'Tunai & QRIS disimpan di HP, lalu dikirim saat server bisa dihubungi.'
								: 'Sambungkan internet untuk menyiapkan pembayaran.'}
							onDismiss={() => (statusMinimized = true)}
						/>
					{/if}
					{#if s.kioskQueue?.pending}
						<PosStatusCard
							floating
							icon={Clock3}
							title={`${s.kioskQueue.pending} transaksi tersimpan di HP`}
							description="Otomatis terkirim saat server bisa dihubungi. Belum masuk laporan."
							onDismiss={!s.kioskOffline ? () => (statusMinimized = true) : undefined}
						/>
					{/if}
					{#if s.kioskQueue?.review.length}
						<PosStatusCard
							floating
							icon={TriangleAlert}
							tone="attention"
							title={`${s.kioskQueue.review.length} transaksi perlu diperiksa`}
							onDismiss={!s.kioskOffline && !s.kioskQueue?.pending
								? () => (statusMinimized = true)
								: undefined}
						>
							<details class="text-xs">
								<summary
									class="flex min-h-9 cursor-pointer list-none items-center font-semibold underline underline-offset-4"
									>Lihat alasan</summary
								>
								<ul class="grid gap-2 border-t border-amber-200 pt-2">
									{#each s.kioskQueue.review as entry (entry.id)}
										<li class="wrap-break-word">
											<p class="font-bold text-amber-950">
												{entry.customerName} · {entry.payment === 'qris' ? 'QRIS' : 'Tunai'} · Rp {formatRupiah(
													entry.total
												)}
											</p>
											<p class="mt-0.5 text-amber-900">{entry.message}</p>
										</li>
									{/each}
								</ul>
							</details>
						</PosStatusCard>
					{/if}
					{#if s.pendingKioskPayment}
						<PosStatusCard
							floating
							icon={TriangleAlert}
							tone="attention"
							title="Pembayaran belum terkonfirmasi"
							onDismiss={!s.kioskOffline && !s.kioskQueue?.pending && !s.kioskQueue?.review.length
								? () => (statusMinimized = true)
								: undefined}
						>
							<a
								href="/pos/bayar"
								class="inline-flex min-h-9 items-center text-xs font-semibold underline underline-offset-4"
								>Periksa pembayaran</a
							>
						</PosStatusCard>
					{/if}
				</div>
			</aside>
		{/if}
	{/if}
</div>

<style>
	.pos-skeleton-pulse {
		animation: pos-skeleton-pulse 1.2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
	}
	@keyframes pos-skeleton-pulse {
		0%,
		100% {
			opacity: 1;
		}
		50% {
			opacity: 0.4;
		}
	}
</style>
