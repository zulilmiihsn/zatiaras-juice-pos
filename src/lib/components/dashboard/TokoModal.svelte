<script lang="ts">
	import AppModal from '$lib/components/shared/AppModal.svelte';
	import Store from '@lucide/svelte/icons/store';
	import Lock from '@lucide/svelte/icons/lock';
	import X from '@lucide/svelte/icons/x';
	import {
		bukaToko,
		tutupToko,
		resetOwnerShiftPin,
		coordinatedCashSummary
	} from '$lib/services/sesiTokoService';
	import { getNowWita, getTodayWita, witaToUtcISO } from '$lib/utils/dateTime';
	import { formatRupiah } from '$lib/utils/currency';
	import type { TokoSession } from '$lib/types';
	import type { KioskShiftControl } from '$lib/types/store';
	import TokoShiftPinField from './TokoShiftPinField.svelte';
	import {
		executeManagedShiftChange,
		fetchRingkasanTutup,
		resolveCoordinatorPin,
		verifyTokoClose,
		type RingkasanTutup
	} from './tokoModalActions';

	let {
		show = $bindable(false),
		isBukaToko = false,
		sesiAktif = null as TokoSession | null,
		kioskControl = null,
		pinVerifiedViaModal = false,
		onTokoStatusChanged
	} = $props<{
		show: boolean;
		isBukaToko: boolean;
		sesiAktif: TokoSession | null;
		kioskControl?: KioskShiftControl | null;
		pinVerifiedViaModal?: boolean;
		onTokoStatusChanged: () => void;
	}>();

	const requiresCoordinatorPin = $derived(
		Boolean(kioskControl?.pinRequired && !pinVerifiedViaModal)
	);

	let modalAwalInput = $state('');
	let pinErrorToko = $state('');
	let shiftPin = $state('');
	let recoveringPin = $state(false);
	let ownerPassword = $state('');
	let newPin = $state('');
	let resetConfirmed = $state(false);
	let openingId = $state('');
	let saving = $state(false);

	let ringkasanTutup = $state<RingkasanTutup>({
		modalAwal: 0,
		totalPenjualan: 0,
		pemasukanTunai: 0,
		pengeluaranTunai: 0,
		uangKasir: 0
	});

	$effect(() => {
		shiftPin = '';
		pinErrorToko = '';
		recoveringPin = false;
		ownerPassword = '';
		newPin = '';
		resetConfirmed = false;
		if (!show) return;
		if (isBukaToko) {
			modalAwalInput = '';
			openingId = '';
		} else if (kioskControl) {
			ringkasanTutup = coordinatedCashSummary(kioskControl.shift);
		} else {
			void hitungRingkasanTutup();
		}
	});

	async function hitungRingkasanTutup() {
		if (!sesiAktif) return;
		ringkasanTutup = await fetchRingkasanTutup(sesiAktif);
	}

	function setPinRecovery(showRecovery: boolean) {
		recoveringPin = showRecovery;
		ownerPassword = '';
		newPin = '';
		pinErrorToko = '';
		resetConfirmed = false;
	}

	async function handleResetPin(event: SubmitEvent) {
		event.preventDefault();
		if (saving || !show || !requiresCoordinatorPin || kioskControl?.cashierIdentity) return;
		saving = true;
		pinErrorToko = '';
		const chosenPin = newPin;
		try {
			await resetOwnerShiftPin(ownerPassword, chosenPin);
			if (!show) return;
			setPinRecovery(false);
			shiftPin = chosenPin;
			resetConfirmed = true;
		} catch (cause) {
			if (show)
				pinErrorToko = cause instanceof Error ? cause.message : 'Reset PIN belum terkonfirmasi.';
		} finally {
			ownerPassword = '';
			saving = false;
		}
	}

	async function handleBukaToko() {
		if (saving) return;
		pinErrorToko = '';
		const modalAwal = parseInt(modalAwalInput.replace(/\./g, ''), 10);
		if (!Number.isSafeInteger(modalAwal) || modalAwal < 0) {
			pinErrorToko = 'Masukkan modal awal kas yang valid';
			return;
		}
		saving = true;
		try {
			if (kioskControl) {
				// A lost response must not create a fresh open operation on retry.
				openingId ||= crypto.randomUUID();
				await executeManagedShiftChange({
					action: 'open',
					id: openingId,
					openingCash: modalAwal,
					kioskControl,
					pin: resolveCoordinatorPin(requiresCoordinatorPin, shiftPin)
				});
			} else {
				const waktuBuka = witaToUtcISO(getTodayWita(), getNowWita().split('T')[1] || '08:00:00');
				await bukaToko(modalAwal, waktuBuka);
			}
			show = false;
			onTokoStatusChanged();
		} catch (err: unknown) {
			pinErrorToko = err instanceof Error ? err.message : 'Gagal membuka toko';
		} finally {
			saving = false;
		}
	}

	async function handleTutupToko() {
		if (saving) return;
		pinErrorToko = '';
		const id = kioskControl
			? kioskControl.shift.state === 'open'
				? kioskControl.shift.id
				: undefined
			: sesiAktif?.id;
		if (!id) {
			pinErrorToko = 'Tidak ada sesi aktif yang ditemukan';
			return;
		}
		saving = true;
		try {
			await verifyTokoClose({
				id,
				kioskControl,
				ringkasanTutup,
				onSummaryChanged: (summary) => {
					ringkasanTutup = summary;
				}
			});
			if (kioskControl) {
				await executeManagedShiftChange({
					action: 'close',
					id,
					kioskControl,
					pin: resolveCoordinatorPin(requiresCoordinatorPin, shiftPin)
				});
			} else {
				const waktuTutup = witaToUtcISO(getTodayWita(), getNowWita().split('T')[1] || '22:00:00');
				await tutupToko(id, waktuTutup);
			}
			show = false;
			onTokoStatusChanged();
		} catch (err: unknown) {
			pinErrorToko = err instanceof Error ? err.message : 'Gagal menutup toko';
		} finally {
			saving = false;
		}
	}

	function formatModalAwalInput(e: Event) {
		const input = e.target as HTMLInputElement;
		const raw = input.value.replace(/[^0-9]/g, '');
		if (!raw) {
			modalAwalInput = '';
			return;
		}
		const num = parseInt(raw, 10);
		modalAwalInput = isNaN(num) ? '' : formatRupiah(num);
	}
</script>

<AppModal
	open={show}
	label="Modal status sesi toko"
	size="sm"
	align="center"
	zClass="z-dialog"
	panelClass="relative border border-pink-100 bg-white p-6 shadow-2xl md:p-8"
	onClose={() => (show = false)}
>
	<!-- Close Button -->
	<button
		type="button"
		onclick={() => (show = false)}
		class="absolute top-4 right-4 flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-slate-100 text-slate-500 transition-all hover:bg-slate-200 active:scale-95"
		aria-label="Tutup dialog"
	>
		<X size={16} class="stroke-[2.2]" />
	</button>

	{#if isBukaToko}
		<div class="mb-5 flex flex-col items-center text-center">
			<div
				class="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl border border-pink-100 bg-pink-50 text-pink-600"
			>
				<Store size={28} class="stroke-[2.2]" />
			</div>
			<h2 class="text-xl font-bold tracking-tight text-slate-900">Buka Sesi Toko</h2>
			<p class="mt-1 text-xs font-medium text-slate-500">
				Masukkan modal kas awal untuk memulai sesi kasir hari ini.
			</p>
		</div>

		<div class="mb-5">
			<label for="modal-kas-input" class="mb-1.5 block text-xs font-bold text-slate-700"
				>Modal Awal Kas</label
			>
			<div class="relative">
				<span
					class="absolute top-1/2 left-3.5 -translate-y-1/2 text-sm font-bold text-pink-500 select-none"
					>Rp</span
				>
				<input
					id="modal-kas-input"
					type="text"
					inputmode="numeric"
					pattern="[0-9]*"
					min="0"
					bind:value={modalAwalInput}
					oninput={formatModalAwalInput}
					class="w-full rounded-2xl border border-slate-200 bg-slate-50/50 py-3 pr-4 pl-11 text-base font-bold text-slate-900 placeholder-slate-400 shadow-xs transition-all outline-none focus:border-pink-500 focus:bg-white focus:ring-4 focus:ring-pink-500/10"
					placeholder="0"
				/>
			</div>
		</div>

		<TokoShiftPinField
			{requiresCoordinatorPin}
			{recoveringPin}
			hasCashierIdentity={Boolean(kioskControl?.cashierIdentity)}
			{saving}
			{resetConfirmed}
			bind:shiftPin
			bind:ownerPassword
			bind:newPin
			onResetPin={handleResetPin}
			onSetPinRecovery={setPinRecovery}
		/>
		{#if pinErrorToko}
			<div
				role="alert"
				class="mb-4 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-600"
			>
				{pinErrorToko}
			</div>
		{/if}

		<button
			type="button"
			class="flex w-full cursor-pointer items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-pink-600 via-pink-500 to-rose-500 py-3.5 text-sm font-bold text-white shadow-lg shadow-pink-500/25 transition-all hover:opacity-95 active:scale-[0.98]"
			disabled={saving || recoveringPin}
			onclick={handleBukaToko}
		>
			<Store size={18} class="stroke-[2.2]" />
			<span>Buka Toko Sekarang</span>
		</button>
	{:else}
		<div class="mb-5 flex flex-col items-center text-center">
			<div
				class="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl border border-rose-100 bg-rose-50 text-rose-600"
			>
				<Lock size={26} class="stroke-[2.2]" />
			</div>
			<h2 class="text-xl font-bold tracking-tight text-slate-900">Tutup Sesi Toko</h2>
			<p class="mt-1 text-xs font-medium text-slate-500">
				Cocokkan uang di laci dan pastikan antrean di semua HP sudah kosong.
			</p>
		</div>

		<div class="mb-5 space-y-2 text-xs font-medium text-slate-600">
			<div class="flex items-center justify-between rounded-xl bg-slate-50 p-3">
				<span>Modal Awal Kas</span>
				<span class="font-bold text-slate-900">Rp {formatRupiah(ringkasanTutup.modalAwal)}</span>
			</div>
			<div class="flex items-center justify-between rounded-xl bg-slate-50 p-3">
				<span>{kioskControl ? 'Total Penjualan' : 'Total Pemasukan'}</span>
				<span class="font-bold text-slate-900"
					>Rp {formatRupiah(ringkasanTutup.totalPenjualan)}</span
				>
			</div>
			<div
				class="flex items-center justify-between rounded-xl bg-emerald-50/70 p-3 text-emerald-800"
			>
				<span>Pemasukan Tunai</span>
				<span class="font-bold">Rp {formatRupiah(ringkasanTutup.pemasukanTunai)}</span>
			</div>
			{#if !kioskControl || ringkasanTutup.pengeluaranTunai > 0}
				<div class="flex items-center justify-between rounded-xl bg-rose-50/70 p-3 text-rose-800">
					<span>Pengeluaran Tunai</span>
					<span class="font-bold">Rp {formatRupiah(ringkasanTutup.pengeluaranTunai)}</span>
				</div>
			{/if}

			<div
				class="mt-3 flex flex-col items-center justify-center rounded-2xl border-2 border-pink-500/20 bg-pink-50/50 p-4 text-center"
			>
				<span class="text-xs font-bold text-pink-700"
					>{kioskControl ? 'Estimasi kas kios' : 'Uang Kasir Seharusnya (Fisik)'}</span
				>
				<span class="mt-1 text-2xl font-black tracking-tight text-pink-600">
					Rp {formatRupiah(ringkasanTutup.uangKasir)}
				</span>
				<span class="mt-1 text-[11px] text-slate-400"
					>{kioskControl
						? 'Modal awal + penjualan tunai + kas masuk Catat − kas keluar Catat yang sudah diterima kios.'
						: 'Pastikan uang fisik di laci kasir sesuai'}</span
				>
			</div>
		</div>

		<TokoShiftPinField
			{requiresCoordinatorPin}
			{recoveringPin}
			hasCashierIdentity={Boolean(kioskControl?.cashierIdentity)}
			{saving}
			{resetConfirmed}
			bind:shiftPin
			bind:ownerPassword
			bind:newPin
			onResetPin={handleResetPin}
			onSetPinRecovery={setPinRecovery}
		/>
		{#if pinErrorToko}
			<div
				role="alert"
				class="mb-4 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-600"
			>
				{pinErrorToko}
			</div>
		{/if}

		<button
			type="button"
			class="flex w-full cursor-pointer items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-rose-600 to-pink-600 py-3.5 text-sm font-bold text-white shadow-lg shadow-rose-500/25 transition-all hover:opacity-95 active:scale-[0.98]"
			disabled={saving || recoveringPin}
			onclick={handleTutupToko}
		>
			<Lock size={18} class="stroke-[2.2]" />
			<span>Konfirmasi & Tutup Toko</span>
		</button>
	{/if}
</AppModal>
