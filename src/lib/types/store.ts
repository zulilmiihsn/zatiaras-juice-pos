/**
 * Definisi tipe state management dan sesi toko.
 */

/**
 * Representasi sesi toko aktif dari tabel `sesi_toko`.
 * Digunakan di dashboard (buka/tutup toko) dan POS.
 */
export interface TokoSession {
	id: string;
	kas_awal: number;
	waktu_buka: string;
	waktu_tutup?: string;
	is_active: boolean;
}

export interface KioskShiftControl {
	source: 'kiosk';
	cashierIdentity?: { branch: string; userId: string };
	pinRequired: boolean;
	shift:
		| { state: 'closed' | 'uninitialized' | 'policy-blocked' }
		| {
				state: 'open';
				id: string;
				openingCash: number;
				salesSummary: {
					cashSales: number;
					nonCashSales: number;
					manualCashIn?: number;
					manualCashOut?: number;
					expectedCash: number;
					saleCount: number;
				};
		  };
}

export type StoreShiftControl = { source: 'd1' } | KioskShiftControl;
