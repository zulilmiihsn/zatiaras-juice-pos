import { transactionService } from '$lib/services/transactionService';
import {
	getSesiSummary,
	readCashierShiftControl,
	readOwnerShiftControl,
	changeOwnerShift,
	changeCashierShift,
	coordinatedCashSummary
} from '$lib/services/sesiTokoService';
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

export interface RingkasanTutup {
	modalAwal: number;
	totalPenjualan: number;
	pemasukanTunai: number;
	pengeluaranTunai: number;
	uangKasir: number;
}

export async function fetchRingkasanTutup(sesiAktif: TokoSession): Promise<RingkasanTutup> {
	// Ringkasan server: agregasi SELURUH ledger sesi (bukan 200 baris pertama).
	try {
		const summary = await getSesiSummary(sesiAktif.id);
		if (summary) {
			return {
				modalAwal: summary.modalAwal,
				totalPenjualan: summary.totalPemasukan,
				pemasukanTunai: summary.pemasukanTunai,
				pengeluaranTunai: summary.pengeluaranTunai,
				uangKasir: summary.uangKasir
			};
		}
	} catch {
		// Summary endpoint is an optimization; legacy ledger aggregation below remains the fallback.
	}
	const kasRaw = (await transactionService.getRows('buku_kas', {
		id_sesi_toko: sesiAktif.id
	})) as unknown as BukuKasRecord[];

	const kas: BukuKasRecord[] = Array.isArray(kasRaw) ? kasRaw : [];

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

	return {
		modalAwal: modalAwalValue,
		totalPenjualan,
		pemasukanTunai: penjualanTunai,
		pengeluaranTunai,
		uangKasir
	};
}

export function resolveCoordinatorPin(
	requiresCoordinatorPin: boolean,
	shiftPin: string
): string | undefined {
	if (!requiresCoordinatorPin) return undefined;
	if (!/^\d{4}$/.test(shiftPin)) throw new Error('Masukkan PIN toko 4 digit.');
	return shiftPin;
}

export async function executeManagedShiftChange(params: {
	action: 'open' | 'close';
	id: string;
	openingCash?: number;
	kioskControl: KioskShiftControl;
	pin: string | undefined;
}) {
	const { action, id, openingCash, kioskControl, pin } = params;
	const cashier = kioskControl.cashierIdentity;
	if (action === 'close' && hasManagedCashierSession()) {
		const branch = selectedBranch.value;
		const epoch = selectedBranch.contextEpoch;
		const revision = getOfflineSessionRevision();
		const user = readOfflineSessionSnapshot()?.user;
		const identity =
			cashier ??
			(user?.branch === branch && typeof user.id === 'string' ? { branch, userId: user.id } : null);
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
	const shift = kioskControl.shift;
	const key = kioskPosCartKey(
		cashier.branch,
		cashier.userId,
		shift?.state === 'open' ? shift.id : null
	);
	if (readPendingKioskPayment(cashier) || hasScopedCart(key))
		throw new Error('Selesaikan keranjang dan pembayaran terlebih dahulu.');
	await changeCashierShift(cashier, action, { id, openingCash, pin });
}

export async function verifyTokoClose(params: {
	id: string;
	kioskControl: KioskShiftControl | null;
	ringkasanTutup: RingkasanTutup;
	onSummaryChanged: (summary: RingkasanTutup) => void;
}) {
	const { id, kioskControl, ringkasanTutup, onSummaryChanged } = params;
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
			onSummaryChanged(summary);
			throw new Error('Ringkasan berubah. Cocokkan ulang uang di laci sebelum menutup toko.');
		}
	}
	const pending = await getPendingTransactions();
	assertCurrent();
	if (hasPendingCatat(pending, branch, id))
		throw new Error('Masih ada Catat di HP ini. Sinkronkan atau tinjau bersama pemilik dahulu.');
}
