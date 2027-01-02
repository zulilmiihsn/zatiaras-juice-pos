<script lang="ts">
	import { onMount } from 'svelte';
	import { fly } from 'svelte/transition';
	import { cubicOut } from 'svelte/easing';
	import { formatRupiah } from '$lib/utils/currency';
	import { formatOrderDetails } from '$lib/utils/orderDetails';
	import Banknote from '@lucide/svelte/icons/banknote';
	import CreditCard from '@lucide/svelte/icons/credit-card';
	import ReceiptText from '@lucide/svelte/icons/receipt-text';
	import ShoppingBag from '@lucide/svelte/icons/shopping-bag';
	import UserRound from '@lucide/svelte/icons/user-round';
	import WifiOff from '@lucide/svelte/icons/wifi-off';
	import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
	import PosStatusCard from '$lib/components/pos/PosStatusCard.svelte';
	import { createBayarState } from '$lib/stores/bayarState.svelte';
	import BayarCashSheet from './BayarCashSheet.svelte';
	import BayarModals from './BayarModals.svelte';

	const s = createBayarState();
	let offlineBannerMinimized = $state(false);

	const paymentOptions = [
		{ id: 'tunai', label: 'Tunai' },
		{ id: 'qris', label: 'QRIS' }
	];

	onMount(() => {
		const updateConnectionState = () => {
			s.setOffline(!navigator.onLine);
		};
		updateConnectionState();
		window.addEventListener('online', updateConnectionState);
		window.addEventListener('offline', updateConnectionState);
		s.init();
		return () => {
			window.removeEventListener('online', updateConnectionState);
			window.removeEventListener('offline', updateConnectionState);
		};
	});
</script>

<main class="page-content bg-canvas min-h-dvh flex-1 overflow-y-auto pb-28">
	<!-- Fluid Wave Header for Payment -->
	<div class="page-header relative px-5 pt-4 pb-12 md:pt-6 md:pb-14">
		<!-- Ambient background blur shapes -->
		<div
			class="pointer-events-none absolute -top-8 -right-8 h-36 w-36 rounded-full bg-white/20 blur-xl"
		></div>
		<div
			class="pointer-events-none absolute bottom-0 -left-6 h-32 w-32 rounded-full bg-rose-400/25 blur-xl"
		></div>

		<div class="relative z-10 mb-3 text-center">
			<h1 class="text-lg font-bold tracking-tight text-white drop-shadow-xs">
				Konfirmasi Pembayaran
			</h1>
			<p class="text-xs font-medium text-white/90">
				Periksa pesanan sebelum menyelesaikan pembayaran
			</p>
		</div>

		{#if !s.kioskCartIssue && !s.pendingKiosk}
			<!-- Hero Total Card Floating on Wave -->
			<div
				class="relative z-10 mx-auto max-w-sm rounded-full border border-white/40 bg-white/25 px-6 py-2.5 text-center text-white shadow-sm backdrop-blur-xl sm:max-w-md md:max-w-lg md:py-3.5"
			>
				<span class="text-[11px] font-bold tracking-wider text-white/90 uppercase md:text-xs"
					>Total Pembayaran</span
				>
				<div class="text-2xl font-black tracking-tight drop-shadow-xs sm:text-3xl md:text-4xl">
					Rp {formatRupiah(s.totalHarga)}
				</div>
			</div>
		{/if}
	</div>

	<div
		class="relative z-20 mx-auto mt-3 w-full max-w-lg px-4 sm:max-w-2xl md:max-w-4xl md:px-6 lg:max-w-5xl"
	>
		{#if s.pendingKiosk}
			<PosStatusCard
				icon={TriangleAlert}
				tone="attention"
				title={s.pendingKioskReview
					? 'Pemeriksaan belum tersimpan'
					: s.pendingKioskOffline
						? 'Pembayaran belum tersimpan'
						: 'Pembayaran belum terkonfirmasi'}
				description="Jangan buat transaksi baru untuk pembayaran ini."
			>
				<button
					type="button"
					class="mt-2 min-h-10 rounded-lg border border-amber-300 bg-white px-3 py-2 text-sm font-semibold disabled:opacity-50"
					disabled={s.isProcessingPayment ||
						(s.isOffline && !s.pendingKioskOffline && !s.pendingKioskReview)}
					onclick={s.retryKioskPayment}
					>{s.pendingKioskReview
						? 'Simpan untuk diperiksa'
						: s.pendingKioskOffline
							? 'Simpan pembayaran yang sama'
							: 'Ulangi pembayaran yang sama'}</button
				>
			</PosStatusCard>
		{:else if s.kioskCartIssue}
			<PosStatusCard
				icon={TriangleAlert}
				tone="attention"
				title="Periksa ulang pesanan"
				description={s.kioskCartIssue}
			>
				<p class="mt-1 text-xs leading-5">
					Hapus item yang bermasalah dari keranjang, lalu pilih ulang sebelum menerima pembayaran.
					Jika sudah dibayar, jangan tagih ulang.
				</p>
				<a
					class="mt-2 inline-flex min-h-10 items-center rounded-lg border border-amber-300 bg-white px-3 text-sm font-semibold"
					href="/pos">Kembali ke Kasir</a
				>
			</PosStatusCard>
		{:else if s.cart.length === 0}
			<div
				class="glass-card flex min-h-[50dvh] flex-col items-center justify-center rounded-[24px] p-8 text-center shadow-lg"
			>
				<ShoppingBag class="mb-4 h-12 w-12 text-slate-400" />
				<div class="mb-2 text-xl font-bold text-slate-900">Keranjang Masih Kosong</div>
				<div class="mb-5 max-w-xs text-xs font-medium text-slate-500">
					Pilih menu dari layar kasir sebelum melanjutkan ke pembayaran.
				</div>
				<a
					class="inline-block rounded-full bg-gradient-to-r from-pink-600 to-rose-500 px-6 py-3 text-sm font-bold text-white shadow-md transition-all duration-200 active:scale-95"
					href="/pos">Kembali ke Kasir</a
				>
			</div>
		{:else}
			<div class="grid grid-cols-1 gap-4 pb-8 md:grid-cols-12 md:items-start md:gap-6">
				<!-- Left Column: Customer Info & Order Details (col-span-7) -->
				<div class="flex flex-col gap-3.5 md:col-span-7">
					<!-- 1. Nama Pelanggan (Soft Float Card) -->
					<div class="soft-float-card p-4 transition-all duration-200 md:p-5">
						<label
							class="mb-2 flex items-center gap-2 text-xs font-bold tracking-wider text-slate-500 uppercase md:text-sm"
							for="nama"
						>
							<UserRound class="h-4 w-4 text-pink-600" />
							Nama Pelanggan
						</label>
						<input
							id="nama"
							type="text"
							class="w-full rounded-full border border-slate-200/90 bg-slate-50/60 px-4 py-2.5 text-sm font-bold text-slate-900 shadow-xs transition-all duration-200 outline-none placeholder:font-normal placeholder:text-slate-400 focus:border-pink-500 focus:bg-white focus:ring-4 focus:ring-pink-500/10 md:py-3 md:text-base"
							placeholder="Ilham / Meja 2"
							bind:value={s.customerName}
							maxlength="50"
						/>
					</div>

					<!-- 2. Pesanan Ringkasan (Glassmorphic Card) -->
					<div class="glass-card rounded-[28px] p-4.5 shadow-lg md:p-6">
						<div class="mb-3 flex items-center justify-between">
							<div
								class="flex items-center gap-2 text-xs font-bold tracking-wider text-slate-700 uppercase md:text-sm"
							>
								<ReceiptText class="h-4 w-4 text-pink-600" />
								Rincian Pesanan
							</div>
							<div
								class="rounded-full bg-pink-100/80 px-3 py-0.5 text-[11px] font-bold text-pink-800 md:text-xs"
							>
								{s.totalQty} item
							</div>
						</div>
						<ul class="divide-y divide-slate-100">
							{#each s.cart as item (s.cartItemKey(item))}
								{const isJumbo = $derived(item.porsi === 'jumbo')}
								{const basePrice = $derived(
									isJumbo
										? (item.product.harga_jumbo ?? item.product.harga ?? 0)
										: (item.product.harga ?? 0)
								)}
								<li class="flex flex-col gap-1 py-2.5 md:py-3">
									<div class="flex items-start justify-between gap-3">
										<div class="min-w-0">
											<div
												class="flex items-center gap-1.5 truncate text-sm font-bold text-slate-900 md:text-base"
											>
												<span class="truncate">{item.product.nama}</span>
												{#if isJumbo}
													<span
														class="rounded-md bg-rose-50 px-1.5 py-0.5 text-[10px] font-bold text-rose-600 ring-1 ring-rose-200/70"
													>
														Jumbo
													</span>
												{/if}
											</div>
											<div class="mt-0.5 text-xs font-semibold text-slate-400">
												{item.jumlah}x @ Rp {formatRupiah(basePrice)}
											</div>
										</div>
										<span class="shrink-0 text-sm font-bold text-pink-700 md:text-base"
											>Rp {formatRupiah(basePrice * item.jumlah)}</span
										>
									</div>
									{#if item.addOns && item.addOns.length > 0}
										<div
											class="mt-1 flex flex-col gap-0.5 rounded-xl bg-slate-50/80 px-3 py-1.5 text-xs"
										>
											{#each item.addOns as ekstra (ekstra.id)}
												<div class="flex justify-between gap-3 font-medium text-slate-600">
													<span class="truncate">+ {ekstra.nama}</span>
													<span class="shrink-0 font-bold"
														>Rp {formatRupiah((ekstra.harga ?? 0) * item.jumlah)}</span
													>
												</div>
											{/each}
										</div>
									{/if}
									{#if (item.gula && item.gula !== 'normal') || (item.es && item.es !== 'normal') || (item.catatan && item.catatan.trim())}
										<div class="text-[11px] font-medium text-slate-400">
											{formatOrderDetails(item)}
										</div>
									{/if}
								</li>
							{/each}
						</ul>
					</div>
				</div>

				<!-- Right Column: Payment Method & Action Buttons (col-span-5) -->
				<div class="flex flex-col gap-3.5 md:sticky md:top-6 md:col-span-5">
					<!-- 3. Metode Pembayaran (Pill Buttons) -->
					<div class="soft-float-card p-4.5 md:p-5">
						<div class="mb-3 text-xs font-bold tracking-wider text-slate-500 uppercase md:text-sm">
							Pilih Metode Pembayaran
						</div>
						<div class="grid grid-cols-2 gap-3">
							{#each paymentOptions as opt (opt.id)}
								<button
									type="button"
									class="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border-2 px-4 py-4 transition-all duration-150 active:scale-95 {s.paymentMethod ===
									opt.id
										? 'border-pink-500 bg-pink-50/80 text-pink-700 shadow-md shadow-pink-500/10'
										: 'border-slate-100 bg-white text-slate-600 hover:border-slate-200'}"
									onclick={() => s.handleSetPaymentMethod(opt.id)}
								>
									<div
										class="flex h-11 w-11 items-center justify-center rounded-xl {s.paymentMethod ===
										opt.id
											? 'bg-pink-500 text-white'
											: 'bg-slate-100 text-slate-500'}"
									>
										{#if opt.id === 'tunai'}
											<Banknote class="h-5.5 w-5.5" />
										{:else}
											<CreditCard class="h-5.5 w-5.5" />
										{/if}
									</div>
									<span class="text-xs font-bold md:text-sm">{opt.label}</span>
								</button>
							{/each}
						</div>
					</div>

					<!-- 4. Konfirmasi & Batalkan Buttons -->
					<div class="mt-1 flex flex-col gap-2.5">
						<button
							type="button"
							class="w-full cursor-pointer rounded-full bg-gradient-to-r from-pink-600 via-pink-500 to-rose-500 py-4 text-base font-bold text-white shadow-xl shadow-pink-500/25 transition-all duration-200 hover:opacity-95 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
							onclick={s.handleBayar}
							disabled={!s.canPay}
						>
							Konfirmasi & Proses Transaksi
						</button>
						{#if !s.canPay}
							<div class="text-center text-xs font-bold text-rose-500">
								{#if !s.paymentMethod && !s.customerName.trim()}
									Mohon isi nama pelanggan & pilih metode pembayaran
								{:else if !s.paymentMethod}
									Mohon pilih metode pembayaran
								{:else}
									Mohon isi nama pelanggan
								{/if}
							</div>
						{/if}
						<button
							class="mx-auto block w-full cursor-pointer rounded-full border border-slate-200/90 bg-white py-3 text-xs font-extrabold text-slate-500 shadow-xs transition-all duration-200 hover:bg-slate-50 active:scale-[0.98]"
							type="button"
							onclick={s.handleCancel}
						>
							Batalkan Transaksi
						</button>
					</div>
				</div>
			</div>
		{/if}
	</div>
	{#if s.isOffline && !s.pendingKiosk && !s.kioskCartIssue && s.cart.length > 0}
		<aside
			aria-label="Status koneksi pembayaran"
			class="z-fab pointer-events-none fixed inset-x-0 bottom-4 mx-auto flex w-full max-w-md justify-center px-4"
			transition:fly={{ y: 16, duration: 200, easing: cubicOut }}
		>
			{#if offlineBannerMinimized}
				<button
					type="button"
					onclick={() => (offlineBannerMinimized = false)}
					class="pointer-events-auto flex min-h-11 cursor-pointer items-center gap-2 rounded-full border px-4 py-2 text-xs font-bold shadow-lg backdrop-blur-xl transition-transform active:scale-95 {s.kiosk &&
					!s.canQueueKiosk
						? 'border-amber-200/90 bg-amber-50/95 text-amber-950 ring-1 shadow-amber-950/10 ring-amber-500/20'
						: 'border-pink-200/90 bg-white/95 text-slate-800 ring-1 shadow-pink-950/10 ring-pink-500/15'}"
				>
					<WifiOff
						class="size-4 {s.kiosk && !s.canQueueKiosk ? 'text-amber-700' : 'text-pink-600'}"
						aria-hidden="true"
					/>
					<span>{s.kiosk ? 'Mode lokal' : 'Tanpa koneksi'}</span>
				</button>
			{:else}
				<div class="pointer-events-auto w-full">
					<PosStatusCard
						floating
						icon={WifiOff}
						tone={s.kiosk && !s.canQueueKiosk ? 'attention' : 'neutral'}
						title={s.kiosk ? 'Mode lokal' : 'Tanpa koneksi'}
						description={s.kiosk && !s.canQueueKiosk
							? 'Sambungkan internet untuk menyiapkan pembayaran.'
							: 'Tunai & QRIS disimpan di HP, otomatis dikirim saat server bisa dihubungi.'}
						onDismiss={() => (offlineBannerMinimized = true)}
					/>
				</div>
			{/if}
		</aside>
	{/if}
</main>

<BayarCashSheet {s} />

<BayarModals {s} />
