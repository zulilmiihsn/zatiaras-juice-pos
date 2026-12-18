<script lang="ts">
	import AppModal from '$lib/components/shared/AppModal.svelte';
	import Store from '@lucide/svelte/icons/store';
	import Lock from '@lucide/svelte/icons/lock';
	import X from '@lucide/svelte/icons/x';
	import { transactionService } from '$lib/services/transactionService';
	import {
		bukaToko,
		tutupToko,
		getSesiSummary,
		readCashierShiftControl,
		readOwnerShiftControl,
		changeOwnerShift,
		changeCashierShift,
		resetOwnerShiftPin,
		coordinatedCashSummary
	} from '$lib/services/sesiTokoService';
	import { getNowWita, getTodayWita, witaToUtcISO } from '$lib/utils/dateTime';
	import { formatRupiah } from '$lib/utils/currency';
	import type { BukuKasRecord, TokoSession } from '$lib/types';
	import { readPendingKioskPayment } from '$lib/services/kioskPosPayment';
	import { readKioskSales } from '$lib/services/kioskSaleOutbox';
	import {
		getOfflineSessionRevision,
		hasManagedCashierSession,
		readOfflineSessionSnapshot
	} from '$lib/auth/offlineSession';
	import { getPendingTransactions } from '$lib/utils/offline';
	import { hasPendingCatat } from '$lib/utils/offlineQueue';
	import { selectedBranch } from '$lib/stores/selectedBranch.svelte';
	import { kioskPosCartKey } from '$lib/services/kioskPosSession';
	import { hasScopedCart } from '$lib/stores/posCart.svelte';
	import type { KioskShiftControl } from '$lib/types/store';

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

	let ringkasanTutup = $state({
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
		// Ringkasan server: agregasi SELURUH ledger sesi (bukan 200 baris pertama).
		try {
			const summary = await getSesiSummary(sesiAktif.id);
			if (summary) {
				ringkasanTutup = {
					modalAwal: summary.modalAwal,
					totalPenjualan: summary.totalPemasukan,
					pemasukanTunai: summary.pemasukanTunai,
					pengeluaranTunai: summary.pengeluaranTunai,
					uangKasir: summary.uangKasir
				};
				return;
			}
		} catch {
			// Summary endpoint is an optimization; legacy ledger aggregation below remains the fallback.
		}
		const kasRaw = (await transactionService.getRows('buku_kas', {
			id_sesi_toko: sesiAktif.id
		})) as unknown as BukuKasRecord[];

		let kas: BukuKasRecord[] = Array.isArray(kasRaw) ? kasRaw : [];

		// Penjualan tunai (semua pemasukan tunai)
		const penjualanTunai = kas
			.filter((t) => t.tipe === 'in' && t.metode_bayar === 'tunai')
			.reduce((a, b) => a + (b.nominal || 0), 0);
		// Pengeluaran tunai
		const pengeluaranTunai = kas
			.filter((t) => t.tipe === 'out' && t.metode_bayar === 'tunai')
			.reduce((a, b) => a + (b.nominal || 0), 0);
		const modalAwalValue = sesiAktif.kas_awal || 0;
		// Total penjualan = semua pemasukan (in)
		const totalPenjualan = kas
			.filter((t) => t.tipe === 'in')
			.reduce((a, b) => a + (b.nominal || 0), 0);

		// Uang kasir = modal awal + pemasukan tunai - pengeluaran tunai
		const uangKasir = modalAwalValue + penjualanTunai - pengeluaranTunai;

		ringkasanTutup = {
			modalAwal: modalAwalValue,
			totalPenjualan,
			pemasukanTunai: penjualanTunai,
			pengeluaranTunai,
			uangKasir
		};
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

	function coordinatorPin() {
		if (!requiresCoordinatorPin) return undefined;
		if (!/^\d{4}$/.test(shiftPin)) throw new Error('Masukkan PIN toko 4 digit.');
		return shiftPin;
	}

	async function changeManagedShift(action: 'open' | 'close', id: string, openingCash?: number) {
		const pin = coordinatorPin();
		const cashier = kioskControl?.cashierIdentity;
		if (action === 'close' && hasManagedCashierSession()) {
			const branch = selectedBranch.value;
			const epoch = selectedBranch.contextEpoch;
			const revision = getOfflineSessionRevision();
			const user = readOfflineSessionSnapshot()?.user;
			const identity =
				cashier ??
				(user?.branch === branch && typeof user.id === 'string'
					? { branch, userId: user.id }
					: null);
			if (identity) {
				const pending = await readKioskSales(identity);
				if (epoch !== selectedBranch.contextEpoch || revision !== getOfflineSessionRevision())
					throw new Error('Sesi atau cabang berubah. Muat ulang status toko.');
				if (pending.some((entry) => entry.sale.shiftId === id && !entry.review))
					throw new Error(
						'Sinkronkan transaksi yang masih tersimpan di HP ini sebelum menutup toko.'
					);
			}
		}
		if (!cashier) {
			await changeOwnerShift(action, { id, openingCash, pin });
			return;
		}
		const shift = kioskControl?.shift;
		const key = kioskPosCartKey(
			cashier.branch,
			cashier.userId,
			shift?.state === 'open' ? shift.id : null
		);
		if (readPendingKioskPayment(cashier) || hasScopedCart(key))
			throw new Error('Selesaikan keranjang dan pembayaran terlebih dahulu.');
		await changeCashierShift(cashier, action, { id, openingCash, pin });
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
				await changeManagedShift('open', openingId, modalAwal);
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

	async function verifyClose(id: string) {
		const branch = selectedBranch.value;
		const epoch = selectedBranch.contextEpoch;
		const revision = getOfflineSessionRevision();
		const assertCurrent = () => {
			if (epoch !== selectedBranch.contextEpoch || revision !== getOfflineSessionRevision())
				throw new Error('Sesi atau cabang berubah. Muat ulang status toko.');
		};
		if (kioskControl) {
			const cashier = kioskControl.cashierIdentity;
			const latest = await (cashier ? readCashierShiftControl() : readOwnerShiftControl());
			assertCurrent();
			if (
				latest?.source !== 'kiosk' ||
				latest.shift.state !== 'open' ||
				latest.shift.id !== id ||
				latest.cashierIdentity?.userId !== cashier?.userId
			)
				throw new Error('Shift tidak dapat dikonfirmasi. Muat ulang status toko.');
			const summary = coordinatedCashSummary(latest.shift);
			if (
				summary.pemasukanTunai !== ringkasanTutup.pemasukanTunai ||
				summary.pengeluaranTunai !== ringkasanTutup.pengeluaranTunai ||
				summary.totalPenjualan !== ringkasanTutup.totalPenjualan ||
				summary.uangKasir !== ringkasanTutup.uangKasir
			) {
				ringkasanTutup = summary;
				throw new Error('Ringkasan berubah. Cocokkan ulang uang di laci sebelum menutup toko.');
			}
		}
		const pending = await getPendingTransactions();
		assertCurrent();
		if (hasPendingCatat(pending, branch, id))
			throw new Error('Masih ada Catat di HP ini. Sinkronkan atau tinjau bersama pemilik dahulu.');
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
			await verifyClose(id);
			if (kioskControl) await changeManagedShift('close', id);
			else {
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

{#snippet shiftPinField()}
	{#if requiresCoordinatorPin && recoveringPin}
		<form class="mb-4 space-y-2" onsubmit={handleResetPin}>
			<label for="shift-reset-password" class="block text-xs font-bold text-slate-700"
				>Password akun pemilik</label
			>
			<input
				id="shift-reset-password"
				class="form-input"
				type="password"
				autocomplete="current-password"
				bind:value={ownerPassword}
				maxlength="256"
				disabled={saving}
				required
			/>
			<label for="shift-reset-new-pin" class="block text-xs font-bold text-slate-700"
				>PIN buka/tutup baru</label
			>
			<input
				id="shift-reset-new-pin"
				class="form-input"
				type="password"
				inputmode="numeric"
				pattern={'[0-9]{4}'}
				maxlength="4"
				autocomplete="off"
				bind:value={newPin}
				disabled={saving}
				required
			/>
			<p class="text-xs text-slate-600">
				Hanya mengganti PIN buka/tutup toko di cabang ini. Shift dan PIN halaman lain tidak berubah.
			</p>
			<div class="flex gap-3">
				<button type="submit" class="btn-brand-primary" disabled={saving}>Reset PIN</button>
				<button type="button" onclick={() => setPinRecovery(false)} disabled={saving}>Batal</button>
			</div>
		</form>
	{:else if requiresCoordinatorPin}
		<label for="coordinator-shift-pin" class="mb-1.5 block text-xs font-bold text-slate-700"
			>PIN toko</label
		>
		<input
			id="coordinator-shift-pin"
			class="form-input mb-4"
			type="password"
			inputmode="numeric"
			maxlength="4"
			autocomplete="off"
			bind:value={shiftPin}
			disabled={saving}
		/>
		{#if !kioskControl.cashierIdentity}
			<button
				type="button"
				class="mb-4 text-sm font-semibold underline"
				onclick={() => setPinRecovery(true)}
				disabled={saving}>Lupa PIN?</button
			>
		{/if}
		{#if resetConfirmed}<p role="status" class="mb-4 text-sm">PIN baru siap dipakai.</p>{/if}
	{/if}
{/snippet}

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

		{@render shiftPinField()}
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

		{@render shiftPinField()}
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
