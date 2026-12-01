export interface KioskCashierSession {
	scope: 'operasional';
	branch: string;
	userId: string;
	username: string;
	expiresAt: number;
	catalogExpiresAt: number | null;
	pinRequired: boolean;
	shiftStatus:
		| { state: 'open'; id: string; openingCash: number }
		| { state: 'closed' | 'policy-blocked' | 'uninitialized' | 'unknown' };
	products: Array<{
		id: string;
		nama: string;
		harga: number;
		hargaJumbo: number | null;
		addOns: Array<{ id: string; nama: string; harga: number }>;
	}>;
}
