const costFields = [
	'biaya_per_satuan',
	'biaya_beli_terakhir',
	'snapshot_hpp',
	'nominal_hpp',
	'total_hpp',
	'totalAsetStok',
	'marginProduk'
] as const;

export function stripCashierCosts<T extends object>(
	role: string | undefined,
	row: T
): Omit<T, (typeof costFields)[number]> {
	if (role !== 'kasir') return row;
	const visible = { ...row } as Record<string, unknown>;
	for (const field of costFields) delete visible[field];
	// Form kulakan HPP menyimpan nominal di catatan mutasi yang dibuat otomatis.
	if (
		'bahan_id' in visible &&
		typeof visible.catatan === 'string' &&
		/^Belanja Rp\s+[\d.,]+$/i.test(visible.catatan.trim())
	)
		visible.catatan = null;
	return visible as Omit<T, (typeof costFields)[number]>;
}
