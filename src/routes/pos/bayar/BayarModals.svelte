<script lang="ts">
	import AppModal from '$lib/components/shared/AppModal.svelte';
	import NotifModal from '$lib/components/shared/NotifModal.svelte';
	import NomorPesananLabel from '$lib/components/shared/NomorPesananLabel.svelte';
	import { formatRupiah } from '$lib/utils/currency';
	import type { createBayarState } from '$lib/stores/bayarState.svelte';

	type BayarState = ReturnType<typeof createBayarState>;

	let { s }: { s: BayarState } = $props();
</script>

<AppModal
	open={s.showCancelModal}
	label="Batalkan Pembayaran"
	size="sm"
	align="bottom"
	zClass="z-alert"
	panelClass="bg-white p-6"
	onClose={s.closeModal}
>
	<div class="mb-2 text-center text-lg font-extrabold text-slate-900">Batalkan Pembayaran?</div>
	<div class="mb-6 text-center text-xs font-medium text-slate-500">
		Apakah Anda yakin ingin membatalkan pembayaran dan kembali ke kasir?
	</div>
	<div class="flex flex-col gap-2.5">
		<button
			type="button"
			class="min-h-[46px] w-full cursor-pointer rounded-full bg-rose-500 py-3 text-sm font-bold text-white shadow-md shadow-rose-500/20 transition-all hover:bg-rose-600 active:scale-[0.98]"
			onclick={s.confirmCancel}>Ya, Batalkan</button
		>
		<button
			type="button"
			class="min-h-[46px] w-full cursor-pointer rounded-full bg-slate-100 py-3 text-sm font-bold text-slate-600 transition-all hover:bg-slate-200 active:scale-[0.98]"
			onclick={s.closeModal}>Tutup</button
		>
	</div>
</AppModal>

<AppModal
	open={s.showQrisWarning}
	label="Periksa Pembayaran QRIS"
	size="sm"
	align="bottom"
	zClass="z-alert"
	panelClass="bg-white"
	backdropClose={false}
	onClose={s.closeQrisWarning}
>
	<div class="qris-warning-modal flex flex-col items-center gap-4 p-8 pb-6">
		<div
			class="animate-bounceIn warning-icon mb-1 flex h-16 w-16 items-center justify-center rounded-full bg-amber-100 text-amber-600"
		>
			<svg width="36" height="36" fill="none" viewBox="0 0 24 24"
				><circle cx="12" cy="12" r="12" fill="#fde047" opacity="0.18" /><path
					d="M12 8v4m0 4h.01"
					stroke="#d97706"
					stroke-width="2.5"
					stroke-linecap="round"
					stroke-linejoin="round"
				/></svg
			>
		</div>
		<div class="warning-title text-center text-lg font-extrabold text-slate-900">
			Periksa Pembayaran QRIS
		</div>
		<div class="text-center text-xs leading-relaxed text-slate-600">
			Pastikan pembayaran QRIS telah berhasil diterima. Periksa nama merchant dan nominal melalui
			bukti pembayaran atau aplikasi merchant sebelum melanjutkan. Aplikasi ini tidak memverifikasi
			pembayaran QRIS.
		</div>
		<div class="mt-2 flex w-full gap-2.5">
			<button
				type="button"
				disabled={s.isProcessingPayment}
				class="min-h-[46px] flex-1 cursor-pointer rounded-full border border-slate-200 bg-white py-3 text-sm font-bold text-slate-700 transition-all hover:bg-slate-50 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60"
				onclick={s.closeQrisWarning}>Batal</button
			>
			<button
				type="button"
				disabled={s.isProcessingPayment}
				class="warning-btn min-h-[46px] flex-1 cursor-pointer rounded-full bg-gradient-to-r from-pink-600 to-rose-500 py-3 text-sm font-bold text-white shadow-md shadow-pink-500/20 transition-all hover:brightness-105 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60"
				onclick={s.confirmQrisChecked}>Sudah Diperiksa</button
			>
		</div>
	</div>
</AppModal>

<AppModal
	open={s.showSuccessModal}
	label={s.transactionQueuedOffline ? 'Transaksi Tersimpan' : 'Transaksi Berhasil'}
	size="sm"
	align="bottom"
	zClass="z-alert"
	panelClass="items-center gap-3.5 bg-white p-6"
	backdropClose={false}
>
	<div
		class="animate-bounceIn mb-1 flex h-16 w-16 items-center justify-center rounded-full bg-emerald-100 text-emerald-600"
	>
		<svg width="40" height="40" fill="none" viewBox="0 0 24 24"
			><circle cx="12" cy="12" r="12" fill="#4ade80" opacity="0.18" /><path
				d="M7 13l3 3 7-7"
				stroke="#16a34a"
				stroke-width="2.5"
				stroke-linecap="round"
				stroke-linejoin="round"
			/></svg
		>
	</div>
	<div class="text-center text-xl font-black text-slate-900">
		{s.transactionQueuedOffline ? 'Transaksi Tersimpan' : 'Transaksi Berhasil!'}
	</div>
	<NomorPesananLabel
		nomor={s.nomorPesanan}
		menunggu={s.transactionQueuedOffline}
		kelas="text-center text-4xl font-extrabold tabular-nums leading-none tracking-tight text-pink-700"
		kelasMenunggu="text-center text-4xl font-extrabold tabular-nums leading-none tracking-tight text-amber-600"
	/>
	<div class="text-center text-xs leading-relaxed text-slate-600">
		{#if s.transactionQueuedOffline}
			{s.kiosk
				? 'Tersimpan di HP, belum masuk laporan.'
				: 'Tersimpan di perangkat dan menunggu sinkronisasi.'}<br />
		{:else}
			Pembayaran {s.paymentMethod === 'tunai' ? 'tunai' : s.paymentMethod.toUpperCase()} telah diterima.<br
			/>
		{/if}
		{#if s.legacyDraft}<p>
				Pembayaran lama telah diproses. Keranjang tidak dikosongkan. Periksa isinya agar tidak
				menagih dua kali.
			</p>{/if}
		{#if s.customerName.trim()}
			<span class="font-bold text-pink-600">{s.customerName.trim()}</span><br />
		{/if}
	</div>
	<div
		class="flex w-full flex-col gap-1.5 rounded-2xl border border-slate-100/90 bg-slate-50 p-3.5 text-xs"
	>
		<div class="flex justify-between font-medium text-slate-500">
			<span>Total Tagihan</span><span class="font-extrabold text-pink-600"
				>Rp {formatRupiah(s.totalHarga)}</span
			>
		</div>
		<div class="flex justify-between font-medium text-slate-500">
			<span>Dibayar</span><span class="font-bold text-slate-800"
				>Rp {s.cashReceived ? formatRupiah(parseInt(s.cashReceived)) : '0'}</span
			>
		</div>
		<div class="flex justify-between border-t border-slate-200/60 pt-1 font-medium text-slate-500">
			<span>Kembalian</span><span class="font-extrabold text-emerald-600"
				>Rp {s.kembalian >= 0 ? formatRupiah(s.kembalian) : '0'}</span
			>
		</div>
	</div>
	<div class="flex w-full flex-col gap-2.5 pt-1">
		{#if !s.kiosk || !s.transactionQueuedOffline}
			<button
				type="button"
				class="min-h-[46px] w-full cursor-pointer rounded-full bg-emerald-600 py-3 text-sm font-bold text-white shadow-md shadow-emerald-600/20 transition-all hover:bg-emerald-700 active:scale-[0.98]"
				disabled={s.isPrinting}
				aria-busy={s.isPrinting}
				onclick={s.printStrukViaEscPosService}
				>{s.isPrinting ? 'Mengirim struk...' : 'Cetak Struk'}</button
			>
		{/if}
		<button
			type="button"
			class="min-h-[46px] w-full cursor-pointer rounded-full border-2 border-pink-600 bg-white py-3 text-sm font-bold text-pink-700 transition-all hover:bg-pink-50 active:scale-[0.98]"
			onclick={s.handleGoToAntrean}>Lihat Antrean</button
		>
		<button
			type="button"
			class="min-h-[46px] w-full cursor-pointer rounded-full bg-gradient-to-r from-pink-600 to-rose-500 py-3 text-sm font-bold text-white shadow-md shadow-pink-500/20 transition-all hover:brightness-105 active:scale-[0.98]"
			onclick={s.handleBackToKasir}>Kembali ke Kasir</button
		>
	</div>
</AppModal>

<NotifModal
	show={s.showNotifModal}
	message={s.notifModalMsg}
	type={s.notifModalType}
	onClose={s.closeNotifModal}
/>

<style>
	@keyframes bounceIn {
		0% {
			transform: scale(0.7);
			opacity: 0;
		}
		60% {
			transform: scale(1.1);
			opacity: 1;
		}
		100% {
			transform: scale(1);
		}
	}
	.animate-bounceIn {
		animation: bounceIn 0.5s cubic-bezier(0.4, 0, 0.2, 1);
	}
	@media (min-width: 768px) {
		.qris-warning-modal {
			padding: 3rem 2.5rem 2.5rem 2.5rem !important;
		}
		.qris-warning-modal .warning-icon {
			width: 88px !important;
			height: 88px !important;
			min-width: 88px;
			min-height: 88px;
		}
		.qris-warning-modal .warning-title {
			font-size: 2rem !important;
		}
		.qris-warning-modal .warning-btn {
			font-size: 1.25rem !important;
			padding-top: 1.25rem !important;
			padding-bottom: 1.25rem !important;
		}
	}
</style>
