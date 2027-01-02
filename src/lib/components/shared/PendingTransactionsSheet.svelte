<script lang="ts">
	import ModalSheet from '$lib/components/shared/ModalSheet.svelte';
	import DialogRoot from './DialogRoot.svelte';
	import { WITA_TIME_ZONE } from '$lib/utils/dateTime';
	import type { PendingFailureKind, PendingTransaction } from '$lib/utils/offlineQueue';
	import { buildPendingTransactionExport, pendingSummary } from '$lib/utils/offlineQueue';
	import { formatRupiah } from '$lib/utils/currency';
	import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
	import Clock3 from '@lucide/svelte/icons/clock-3';
	import Download from '@lucide/svelte/icons/download';
	import FileWarning from '@lucide/svelte/icons/file-warning';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import ShieldAlert from '@lucide/svelte/icons/shield-alert';
	import Trash2 from '@lucide/svelte/icons/trash-2';

	let {
		open = false,
		transactions = [],
		isOffline = false,
		isSyncing = false,
		canRemove = false,
		onClose,
		onRetry,
		onRetryAll,
		onRemove
	}: {
		open?: boolean;
		transactions?: PendingTransaction[];
		isOffline?: boolean;
		isSyncing?: boolean;
		canRemove?: boolean;
		onClose: () => void;
		onRetry: (queueId: string) => Promise<void>;
		onRetryAll: () => Promise<void>;
		onRemove: (queueId: string) => Promise<void>;
	} = $props();

	let pendingRemoval = $state<PendingTransaction | null>(null);
	let removalBusy = $state(false);

	function formatDate(value: string): string {
		const date = new Date(value);
		if (!Number.isFinite(date.getTime())) return 'Waktu tidak tersedia';
		return new Intl.DateTimeFormat('id-ID', {
			dateStyle: 'medium',
			timeStyle: 'short',
			timeZone: WITA_TIME_ZONE
		}).format(date);
	}

	function statusLabel(item: PendingTransaction): string {
		if (item.status === 'syncing') return 'Sedang dikirim';
		if (item.status === 'failed') return 'Gagal sinkron';
		return 'Menunggu sinkron';
	}

	function failureLabel(kind: PendingFailureKind): string {
		const labels: Record<Exclude<PendingFailureKind, null>, string> = {
			auth: 'Sesi login',
			conflict: 'Perlu pemeriksaan',
			network: 'Jaringan',
			rate_limit: 'Batas permintaan',
			server: 'Server'
		};
		return kind ? labels[kind] : 'Belum ada kegagalan';
	}

	function guidance(kind: PendingFailureKind): string {
		if (kind === 'auth') return 'Masuk ulang dulu, nanti transaksi otomatis dikirim lagi.';
		if (kind === 'conflict') {
			return 'Cek detailnya dan simpan salinan data sebelum coba kirim lagi.';
		}
		if (kind === 'rate_limit') return 'Tunggu sebentar, nanti dikirim ulang otomatis.';
		if (kind === 'server') return 'Data tetap aman di HP. Coba lagi sebentar lagi.';
		if (kind === 'network') return 'Cek sinyal internet. Nanti dikirim ulang otomatis.';
		return 'Transaksi aman di HP dan menunggu dikirim.';
	}

	function exportTransactions(items: PendingTransaction[], suffix: string) {
		const payload = buildPendingTransactionExport(items);
		const blob = new Blob([JSON.stringify(payload, null, 2)], {
			type: 'application/json;charset=utf-8'
		});
		const url = URL.createObjectURL(blob);
		const anchor = document.createElement('a');
		anchor.href = url;
		const safeSuffix = suffix.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
		anchor.download = `zatiaras-offline-${safeSuffix}-${new Date().toISOString().replaceAll(':', '-')}.json`;
		document.body.appendChild(anchor);
		anchor.click();
		anchor.remove();
		URL.revokeObjectURL(url);
	}

	async function confirmRemoval() {
		if (!canRemove || !pendingRemoval || removalBusy) return;
		removalBusy = true;
		try {
			await onRemove(pendingRemoval.queue_id);
			pendingRemoval = null;
		} finally {
			removalBusy = false;
		}
	}
</script>

<ModalSheet {open} title="Antrean transaksi offline" {onClose}>
	<div
		class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pt-2 pb-24"
		data-testid="pending-transaction-sheet"
	>
		<div class="grid grid-cols-[1.3fr_0.7fr] gap-3">
			<div class="rounded-2xl border border-slate-200 bg-slate-50 p-4">
				<div class="mb-1 text-xs font-bold tracking-[0.14em] text-slate-500 uppercase">
					Tersimpan lokal
				</div>
				<div class="text-3xl font-black text-slate-950">{transactions.length}</div>
				<div class="mt-1 text-xs leading-5 text-slate-600">
					Tetap aman di HP sampai terkirim ke server.
				</div>
			</div>
			<div class="rounded-2xl border border-pink-100 bg-pink-50 p-4">
				<div class="mb-1 text-xs font-bold tracking-[0.14em] text-pink-500 uppercase">Gagal</div>
				<div class="text-3xl font-black text-slate-950">
					{transactions.filter((item) => item.status === 'failed').length}
				</div>
				<div class="mt-1 text-xs leading-5 text-slate-600">Perlu dikirim ulang atau dicek.</div>
			</div>
		</div>

		<div class="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3">
			<ShieldAlert class="mt-0.5 h-5 w-5 shrink-0 text-amber-700" />
			<div class="text-xs leading-5 text-amber-950">
				Simpan salinan dulu sebelum menghapus. Transaksi yang dihapus dari HP tidak masuk ke
				laporan.
			</div>
		</div>

		{#if transactions.length === 0}
			<div
				class="flex min-h-56 flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-white px-6 text-center"
			>
				<FileWarning class="mb-3 h-10 w-10 text-slate-400" />
				<div class="text-base font-bold text-slate-900">Tidak ada antrean</div>
				<div class="mt-1 text-sm text-slate-500">Semua transaksi sudah tersinkron.</div>
			</div>
		{:else}
			<div class="flex flex-col gap-3">
				{#each transactions as item (item.queue_id)}
					{const summary = $derived(pendingSummary(item))}
					<section
						class="rounded-2xl border border-slate-200 bg-white p-4 shadow-[0_8px_24px_-18px_rgba(41,37,36,0.45)]"
						data-testid="pending-transaction-item"
					>
						<div class="flex items-start justify-between gap-3">
							<div class="min-w-0">
								<div class="truncate text-base font-black text-slate-950">{summary.code}</div>
								<div class="mt-1 flex items-center gap-1.5 text-xs text-slate-500">
									<Clock3 class="h-3.5 w-3.5" />
									{formatDate(summary.createdAt)}
								</div>
							</div>
							<span
								class="shrink-0 rounded-full px-2.5 py-1 text-[11px] font-bold {item.status ===
								'failed'
									? 'bg-rose-50 text-rose-700'
									: item.status === 'syncing'
										? 'bg-blue-50 text-blue-700'
										: 'bg-amber-50 text-amber-700'}"
							>
								{statusLabel(item)}
							</span>
						</div>

						<div class="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 border-y border-slate-100 py-3">
							<div>
								<div class="text-[11px] font-bold tracking-wide text-slate-400 uppercase">
									{summary.direction}
								</div>
								<div class="mt-0.5 text-sm font-black text-slate-900">
									{summary.total == null ? 'Periksa nominal' : 'Rp ' + formatRupiah(summary.total)}
								</div>
							</div>
							<div>
								<div class="text-[11px] font-bold tracking-wide text-slate-400 uppercase">
									Pembayaran
								</div>
								<div class="mt-0.5 text-sm font-bold text-slate-900 capitalize">
									{summary.payment}
								</div>
							</div>
							<div>
								<div class="text-[11px] font-bold tracking-wide text-slate-400 uppercase">
									Jenis masalah
								</div>
								<div class="mt-0.5 text-sm font-bold text-slate-900">
									{failureLabel(item.failure_kind)}
								</div>
							</div>
							<div>
								<div class="text-[11px] font-bold tracking-wide text-slate-400 uppercase">
									Percobaan
								</div>
								<div class="mt-0.5 text-sm font-bold text-slate-900">{item.attempt_count}</div>
							</div>
						</div>

						{#if item.last_error}
							<div class="mt-3 flex items-start gap-2 rounded-xl bg-rose-50 px-3 py-2.5">
								<AlertTriangle class="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
								<div class="min-w-0 text-xs leading-5 text-rose-900">{item.last_error}</div>
							</div>
						{/if}
						{#if item.sumber !== 'catat' || item.failure_kind !== 'conflict'}
							<div class="mt-3 text-xs leading-5 text-slate-600">{guidance(item.failure_kind)}</div>
						{/if}

						{#if item.sumber === 'catat'}
							<div class="mt-2 text-xs text-slate-600">
								Shift: {item.id_sesi_toko} · ID: {item.id}
								{#if item.failure_kind === 'conflict'}
									<p>
										Cocokkan bukti dan laporan bersama pemilik. Jangan catat ulang sebelum
										diperiksa.
									</p>
								{/if}
							</div>
						{/if}
						<div class="mt-4 flex flex-wrap gap-2">
							{#if !item.requires_owner_review && !(item.sumber === 'catat' && item.failure_kind === 'conflict')}
								<button
									type="button"
									class="inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-bold text-white transition-transform duration-200 active:scale-[0.98] disabled:opacity-45"
									disabled={isOffline || isSyncing}
									onclick={() => onRetry(item.queue_id)}
								>
									<RefreshCw class="h-3.5 w-3.5" />
									Kirim ulang
								</button>
							{/if}
							<button
								type="button"
								class="inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-bold text-slate-700 transition-transform duration-200 active:scale-[0.98]"
								onclick={() =>
									exportTransactions(
										[item],
										item.sumber === 'catat' ? item.queue_id : summary.code
									)}
							>
								<Download class="h-3.5 w-3.5" />
								Simpan data
							</button>
							{#if canRemove && (item.sumber !== 'catat' || item.failure_kind === 'conflict')}
								<button
									type="button"
									class="ml-auto inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs font-bold text-rose-700 transition-transform duration-200 active:scale-[0.98]"
									onclick={() => (pendingRemoval = item)}
								>
									<Trash2 class="h-3.5 w-3.5" />
									{item.sumber === 'catat' ? 'Selesaikan tinjauan' : 'Hapus dari HP'}
								</button>
							{/if}
						</div>
					</section>
				{/each}
			</div>
		{/if}
	</div>

	{#snippet footer()}
		<div class="grid grid-cols-2 gap-3">
			<button
				type="button"
				class="btn-brand-secondary min-h-11 px-4 py-3 text-sm"
				disabled={transactions.length === 0}
				onclick={() => exportTransactions(transactions, 'semua')}
			>
				Simpan semua
			</button>
			<button
				type="button"
				class="btn-brand-primary min-h-11 px-4 py-3 text-sm"
				disabled={isOffline || isSyncing || transactions.length === 0}
				onclick={onRetryAll}
			>
				{isSyncing ? 'Mengirim…' : 'Kirim semua'}
			</button>
		</div>
	{/snippet}
</ModalSheet>

<DialogRoot
	open={Boolean(pendingRemoval)}
	labelledby="remove-pending-title"
	backdropClose={false}
	onClose={() => {
		if (!removalBusy) pendingRemoval = null;
	}}
	class="z-alert items-end justify-center bg-slate-950/40 p-4 backdrop-blur-[2px] sm:items-center"
	data-testid="pending-removal-confirmation"
>
	<div class="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl">
		<div id="remove-pending-title" class="text-lg font-black text-slate-950">Hapus dari HP?</div>
		<p class="mt-2 text-sm leading-6 text-slate-600">
			{#if pendingRemoval?.sumber === 'catat'}
				Pastikan catatan sudah dicocokkan dengan laporan dan salinannya disimpan. Tindakan ini
				menghapus antrean lokal, bukan mencatat ulang atau mengubah laporan.
			{:else}
				Transaksi ini belum masuk laporan. Simpan salinan dulu kalau pelanggan sudah bayar.
			{/if}
		</p>
		<div class="mt-5 grid grid-cols-2 gap-3">
			<button
				type="button"
				class="min-h-11 cursor-pointer rounded-xl border border-slate-200 px-4 py-3 text-sm font-bold text-slate-800 transition-transform duration-200 active:scale-[0.98]"
				onclick={() => (pendingRemoval = null)}
			>
				Batal
			</button>
			<button
				type="button"
				class="min-h-11 cursor-pointer rounded-xl bg-rose-600 px-4 py-3 text-sm font-bold text-white transition-transform duration-200 active:scale-[0.98] disabled:opacity-45"
				disabled={removalBusy}
				onclick={confirmRemoval}
			>
				{removalBusy ? 'Menghapus…' : 'Hapus dari HP'}
			</button>
		</div>
	</div>
</DialogRoot>
