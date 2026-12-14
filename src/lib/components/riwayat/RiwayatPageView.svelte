<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import { goto } from '$app/navigation';
	import ArrowLeft from '@lucide/svelte/icons/arrow-left';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import PageHeader from '$lib/components/shared/PageHeader.svelte';
	import HeaderBackButton from '$lib/components/shared/HeaderBackButton.svelte';
	import DetailTransaksiModal from '$lib/components/shared/DetailTransaksiModal.svelte';
	import DeleteConfirmDialog from '$lib/components/shared/DeleteConfirmDialog.svelte';
	import RiwayatFilterCard from '$lib/components/riwayat/RiwayatFilterCard.svelte';
	import RiwayatTransactionCard from '$lib/components/riwayat/RiwayatTransactionCard.svelte';
	import { isOwnerRole, isKasirRole } from '$lib/utils/roles';
	import { userRole } from '$lib/stores/userRole.svelte';
	import { showToast } from '$lib/stores/toastState.svelte';
	import { refreshBus } from '$lib/utils/refreshBus';
	import { ErrorHandler } from '$lib/utils/errorHandling';
	import { transactionService } from '$lib/services/transactionService';
	import {
		fetchRiwayatPesananPage,
		fetchTransaksiHariIniPage,
		readOfflineReceiptPage,
		type RentangRiwayat
	} from '$lib/services/riwayatService';
	import { handlePinRequired } from '$lib/services/pinAccessService';
	import { DataApiError } from '$lib/services/dataApiClient';
	import { printRiwayatStruk } from '$lib/services/riwayatPrint';
	import type { HistoryItem } from '$lib/types/laporan';

	export type RiwayatMode = 'umum' | 'kasir' | 'pemilik';

	interface Props {
		mode: RiwayatMode;
		offline?: boolean;
	}

	const { mode, offline = false }: Props = $props();

	const config = $derived(
		mode === 'pemilik'
			? {
					backHref: '/pengaturan/pemilik',
					backLabel: 'Kembali ke Pengaturan Pemilik',
					titleToday: 'Riwayat Transaksi Hari Ini',
					titleSevenDays: 'Riwayat Transaksi 7 Hari',
					emptyText: 'Transaksi POS dan operasional akan muncul di sini.',
					showTotalBar: false,
					handlePinError: false,
					listenPageUnlocked: false,
					listenAiAndRefreshBus: true,
					allowManage: true,
					fetcher: fetchTransaksiHariIniPage,
					logContext: 'fetchTransaksiHariIni'
				}
			: mode === 'kasir'
				? {
						backHref: '/pengaturan',
						backLabel: 'Kembali ke Pengaturan',
						titleToday: 'Riwayat Pesanan Hari Ini',
						titleSevenDays: 'Riwayat Pesanan 7 Hari',
						emptyText: 'Transaksi kasir akan muncul di sini.',
						showTotalBar: false,
						handlePinError: true,
						listenPageUnlocked: true,
						listenAiAndRefreshBus: true,
						allowManage: false,
						fetcher: fetchRiwayatPesananPage,
						logContext: 'fetchTransaksiHariIniKasir'
					}
				: {
						backHref: '/pengaturan',
						backLabel: 'Kembali ke Pengaturan',
						titleToday: 'Riwayat Pesanan Hari Ini',
						titleSevenDays: 'Riwayat Pesanan 7 Hari',
						emptyText: 'Transaksi POS dan pencatatan manual akan muncul di sini.',
						showTotalBar: true,
						handlePinError: true,
						listenPageUnlocked: true,
						listenAiAndRefreshBus: false,
						allowManage: false,
						fetcher: fetchRiwayatPesananPage,
						logContext: 'fetchTransaksiHariIni (riwayat kasir)'
					}
	);

	const ownerPaymentOptions = [
		{ value: 'tunai', label: 'Tunai' },
		{ value: 'qris', label: 'QRIS/Non-Tunai' }
	];

	let transaksiHariIni = $state<HistoryItem[]>([]);
	let loading = $state(true);
	let usingLocal = $state(false);
	let localSavedAt = $state<number | null>(null);
	let loadingMore = $state(false);
	let nextCursor = $state<string | null>(null);
	let hasMore = $state(false);
	let searchKeyword = $state('');
	let filterPayment = $state('all');
	let filterRentang: RentangRiwayat = $state('hari-ini');

	let showDetailModal = $state(false);
	let selectedTransaksi = $state<HistoryItem | null>(null);
	let showDeleteModal = $state(false);
	let transaksiToDelete = $state<HistoryItem | null>(null);
	let loadRevision = 0;

	function canDeleteTransaction(): boolean {
		return config.allowManage && isOwnerRole(userRole.value);
	}
	function loadLocalReceipts() {
		const local = readOfflineReceiptPage({ searchKeyword, filterPayment, rentang: filterRentang });
		usingLocal = true;
		localSavedAt = local.savedAt;
		transaksiHariIni = local.items;
		if (selectedTransaksi && !local.items.some((row) => row.id === selectedTransaksi?.id)) {
			selectedTransaksi = null;
			showDetailModal = false;
		}
	}

	async function fetchTransaksiHariIni() {
		const revision = ++loadRevision;
		loadingMore = false;
		loading = true;
		nextCursor = null;
		hasMore = false;
		try {
			if (mode !== 'pemilik' && (offline || !navigator.onLine)) {
				loadLocalReceipts();
				return;
			}
			usingLocal = false;
			const page = await config.fetcher({
				searchKeyword,
				filterPayment,
				rentang: filterRentang
			});
			if (revision !== loadRevision) return;
			transaksiHariIni = page.items;
			nextCursor = page.nextCursor;
			hasMore = page.hasMore;
		} catch (error) {
			if (revision !== loadRevision) return;
			if (
				mode !== 'pemilik' &&
				(error instanceof TypeError ||
					(error instanceof DataApiError && (error.status === 429 || error.status >= 500)))
			) {
				loadLocalReceipts();
				return;
			}
			if (error instanceof DataApiError && (error.status === 401 || error.status === 403)) {
				transaksiHariIni = [];
				selectedTransaksi = null;
				showDetailModal = false;
			}
			if (config.handlePinError && handlePinRequired(error)) return;
			ErrorHandler.logError(error, config.logContext);
			showToast('Gagal memuat data transaksi', 'error');
			if (mode === 'umum') {
				transaksiHariIni = [];
			}
		} finally {
			if (revision === loadRevision) loading = false;
		}
	}

	async function muatLebihBanyak() {
		if (loadingMore || !hasMore || !nextCursor) return;
		const revision = loadRevision;
		loadingMore = true;
		try {
			const page = await config.fetcher(
				{ searchKeyword, filterPayment, rentang: filterRentang },
				nextCursor
			);
			if (revision !== loadRevision) return;
			transaksiHariIni = [...transaksiHariIni, ...page.items];
			nextCursor = page.nextCursor;
			hasMore = page.hasMore;
		} catch (error) {
			if (revision !== loadRevision) return;
			if (error instanceof DataApiError && (error.status === 401 || error.status === 403)) {
				transaksiHariIni = [];
				selectedTransaksi = null;
				showDetailModal = false;
				nextCursor = null;
				hasMore = false;
				if (config.handlePinError && handlePinRequired(error)) return;
			}
			ErrorHandler.logError(error, config.logContext);
			showToast('Gagal memuat halaman berikut', 'error');
		} finally {
			if (revision === loadRevision) loadingMore = false;
		}
	}

	function refreshManual() {
		if (!loading) fetchTransaksiHariIni();
	}

	function openDetail(trx: HistoryItem) {
		selectedTransaksi = { ...trx };
		showDetailModal = true;
	}

	function confirmDeleteTransaksi(trx: HistoryItem) {
		transaksiToDelete = trx;
		showDeleteModal = true;
	}

	async function deleteTransaksi() {
		if (!transaksiToDelete) return;

		if (!canDeleteTransaction()) {
			showToast('Anda tidak memiliki izin untuk menghapus transaksi', 'error');
			return;
		}

		loading = true;
		try {
			if (transaksiToDelete.sumber === 'catat') {
				await transactionService.deleteRows('buku_kas', { id: transaksiToDelete.id });
			} else if (transaksiToDelete.sumber === 'pos') {
				// Server (DELETE /api/transaksi-kasir) reverses summary, restores stock, and deletes both rows atomically.
				const transactionId = transaksiToDelete.transaction_id || transaksiToDelete.id;
				await transactionService.deleteRows('transaksi_kasir', { transaction_id: transactionId });
			} else {
				await transactionService.deleteRows('buku_kas', { id: transaksiToDelete.id });
			}

			showDeleteModal = false;
			showToast('Transaksi berhasil dihapus.', 'success');
		} catch (error) {
			const err = error as Error;
			ErrorHandler.logError(err, 'deleteTransaksi');
			const message = err?.message || 'Unknown error';
			showToast(`Gagal menghapus transaksi: ${message}`, 'error');
		} finally {
			await fetchTransaksiHariIni();
			loading = false;
		}
	}

	async function updatePaymentMethod(newMethod: string) {
		if (!selectedTransaksi || !config.allowManage) return;
		const currentNormalized =
			selectedTransaksi.metode_bayar === 'qris' || selectedTransaksi.metode_bayar === 'non-tunai'
				? 'non-tunai'
				: 'tunai';
		const targetNormalized =
			newMethod === 'qris' || newMethod === 'non-tunai' ? 'non-tunai' : 'tunai';
		if (currentNormalized === targetNormalized) return;

		// Manual ledger rows require client revision (CAS); POS rows are guarded server-side.
		const isPos = selectedTransaksi.sumber === 'pos';
		if (!isPos && selectedTransaksi.revision == null) {
			showToast('Data transaksi usang. Muat ulang lalu coba lagi.', 'error');
			return;
		}
		const payload = isPos
			? { metode_bayar: targetNormalized }
			: { metode_bayar: targetNormalized, revision: selectedTransaksi.revision };

		loading = true;
		try {
			await transactionService.updateRows('buku_kas', payload, { id: selectedTransaksi.id });
			selectedTransaksi = {
				...selectedTransaksi,
				metode_bayar: targetNormalized,
				revision: isPos ? selectedTransaksi.revision : (selectedTransaksi.revision ?? 0) + 1
			};
			showToast('Jenis pembayaran berhasil diubah.', 'success');
			await fetchTransaksiHariIni();
		} catch (e) {
			ErrorHandler.logError(e, 'updatePaymentMethod');
			showToast('Gagal mengubah jenis pembayaran', 'error');
		} finally {
			loading = false;
		}
	}

	async function printStruk() {
		if (!selectedTransaksi) return;

		loading = true;
		try {
			await printRiwayatStruk(selectedTransaksi);
		} catch (err) {
			ErrorHandler.logError(err as Error, 'printStrukDariRiwayat');
			showToast('Gagal mencetak struk', 'error');
		} finally {
			loading = false;
		}
	}

	let reloadHandler: EventListener | null = null;
	let offRiwayat: (() => void) | null = null;

	let localTimer: ReturnType<typeof setInterval> | undefined;
	const recheckLocal = () => {
		if (usingLocal) loadLocalReceipts();
	};
	const networkChanged = () => {
		if (mode !== 'pemilik') void fetchTransaksiHariIni();
	};
	onMount(async () => {
		if (mode === 'kasir' && !isKasirRole(userRole.value)) {
			goto('/unauthorized');
			return;
		}
		if (mode === 'pemilik' && !isOwnerRole(userRole.value)) {
			goto('/unauthorized');
			return;
		}

		window.addEventListener('online', networkChanged);
		window.addEventListener('offline', networkChanged);
		window.addEventListener('storage', recheckLocal);
		localTimer = setInterval(recheckLocal, 5000);
		reloadHandler = () => void fetchTransaksiHariIni();
		if (typeof window !== 'undefined') {
			if (config.listenPageUnlocked) {
				window.addEventListener('page-unlocked', reloadHandler);
			}
			if (config.listenAiAndRefreshBus) {
				window.addEventListener('ai-recommendations-applied', reloadHandler);
				offRiwayat = refreshBus.on('riwayat', async () => {
					await fetchTransaksiHariIni();
				});
			}
		}

		await fetchTransaksiHariIni();
	});

	onDestroy(() => {
		loadRevision++;
		clearInterval(localTimer);
		if (typeof window !== 'undefined') {
			window.removeEventListener('online', networkChanged);
			window.removeEventListener('offline', networkChanged);
			window.removeEventListener('storage', recheckLocal);
		}
		if (typeof window !== 'undefined' && reloadHandler) {
			if (config.listenPageUnlocked) {
				window.removeEventListener('page-unlocked', reloadHandler);
			}
			if (config.listenAiAndRefreshBus) {
				window.removeEventListener('ai-recommendations-applied', reloadHandler);
			}
		}
		if (offRiwayat) {
			offRiwayat();
			offRiwayat = null;
		}
	});
</script>

<div class="page-content bg-canvas flex min-h-dvh flex-col pb-12">
	<PageHeader variant="compact">
		<div class="mx-auto flex w-full max-w-5xl items-center justify-between">
			<HeaderBackButton href={config.backHref} label={config.backLabel}>
				<ArrowLeft class="h-5 w-5 stroke-[2.2]" />
			</HeaderBackButton>
			<h1 class="text-lg font-bold tracking-tight text-white drop-shadow-xs">
				{filterRentang === '7-hari' ? config.titleSevenDays : config.titleToday}
			</h1>
			<HeaderBackButton label="Refresh" onclick={refreshManual}>
				<RefreshCw class="h-5 w-5 {loading ? 'animate-spin' : ''}" />
			</HeaderBackButton>
		</div>
	</PageHeader>

	<!-- Main Container -->
	<div class="relative z-20 mx-auto -mt-6 w-full max-w-5xl px-4 md:px-6">
		<RiwayatFilterCard
			bind:searchKeyword
			bind:filterPayment
			bind:filterRentang
			onchange={fetchTransaksiHariIni}
		/>

		{#if usingLocal}
			<div class="mb-3 rounded-xl bg-amber-50 p-3 text-sm text-amber-900" role="status">
				{localSavedAt
					? 'Struk tersimpan di HP ini. Daftar tidak mencakup transaksi yang belum terkonfirmasi.'
					: 'Belum ada salinan struk untuk sesi ini. Buka Riwayat Pesanan saat online.'}
			</div>
			{#if offline}
				<a
					class="mb-3 inline-block text-sm font-semibold underline"
					href="/pengaturan/riwayat"
					data-sveltekit-reload
				>
					Muat riwayat dari server
				</a>
			{/if}
		{/if}
		{#if loading}
			<div class="soft-float-card p-10 text-center text-xs font-semibold text-slate-400 md:text-sm">
				<div
					class="mx-auto mb-2 h-6 w-6 animate-spin rounded-full border-2 border-pink-500 border-t-transparent"
				></div>
				Memuat data transaksi...
			</div>
		{:else if transaksiHariIni.length === 0}
			<div class="soft-float-card flex flex-col items-center justify-center p-12 text-center">
				<div
					class="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-pink-50 text-pink-500 shadow-2xs"
				>
					<svg
						class="h-7 w-7"
						fill="none"
						stroke="currentColor"
						stroke-width="1.8"
						viewBox="0 0 24 24"
					>
						<path
							stroke-linecap="round"
							stroke-linejoin="round"
							d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"
						/>
					</svg>
				</div>
				<div class="text-sm font-bold text-slate-800 md:text-base">
					{usingLocal
						? 'Tidak ada struk dalam salinan ini'
						: filterRentang === '7-hari'
							? 'Belum Ada Transaksi 7 Hari Terakhir'
							: 'Belum Ada Transaksi Hari Ini'}
				</div>
				<p class="mt-1 text-xs text-slate-400 md:text-sm">{config.emptyText}</p>
			</div>
		{:else}
			{#if config.showTotalBar}
				<div
					class="mb-3 flex items-center justify-between rounded-2xl border border-pink-100 bg-pink-50/70 px-4 py-2.5 shadow-2xs md:px-5 md:py-3"
				>
					<span class="text-xs font-bold text-slate-600 md:text-sm">Total Transaksi</span>
					<span class="text-xs font-black text-pink-600 md:text-sm"
						>{transaksiHariIni.length} transaksi</span
					>
				</div>
			{/if}

			<div class="flex flex-col gap-2 md:grid md:grid-cols-2 md:gap-3">
				{#each transaksiHariIni as trx (trx.id)}
					<RiwayatTransactionCard
						{trx}
						onOpen={openDetail}
						onHapus={canDeleteTransaction() ? confirmDeleteTransaksi : null}
					/>
				{/each}
			</div>
			{#if hasMore}
				<button
					type="button"
					onclick={muatLebihBanyak}
					disabled={loadingMore}
					class="soft-float-card mt-3 w-full cursor-pointer p-4 text-center text-sm font-bold text-pink-600 transition-all hover:border-pink-200 active:scale-[0.99] disabled:opacity-50"
				>
					{loadingMore ? 'Memuat...' : 'Muat lebih banyak'}
				</button>
			{/if}
		{/if}
	</div>

	{#if config.allowManage}
		<DeleteConfirmDialog
			open={showDeleteModal}
			title="Hapus Transaksi?"
			description="Transaksi yang dihapus tidak dapat dikembalikan. Yakin ingin menghapus transaksi ini?"
			onCancel={() => (showDeleteModal = false)}
			onConfirm={deleteTransaksi}
		/>
	{/if}

	<DetailTransaksiModal
		open={showDetailModal}
		transaksi={selectedTransaksi}
		readonly={!config.allowManage}
		isPrinting={loading}
		paymentOptions={config.allowManage ? ownerPaymentOptions : undefined}
		onClose={() => (showDetailModal = false)}
		onPrint={printStruk}
		onUpdatePaymentMethod={config.allowManage ? updatePaymentMethod : undefined}
	/>
</div>
