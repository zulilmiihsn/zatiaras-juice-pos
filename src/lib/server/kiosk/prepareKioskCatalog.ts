import type { BranchContext } from '../branchResolver';
import { DomainError } from '../domainError';
import { buildPosCatalogForBranch } from '../checkout/catalogUseCase';

export async function buildKioskCatalog(platform: App.Platform | undefined, branch: BranchContext) {
	const {
		version,
		products,
		categories,
		addOns,
		fetched_at,
		expires_at,
		signing_key_id,
		stock_policy
	} = await buildPosCatalogForBranch(platform, branch, 'kiosk');
	return {
		version,
		branch,
		fetched_at,
		expires_at,
		signing_key_id,
		stock_policy,
		categories: categories.map(({ id, nama, deskripsi, is_active }) => ({
			id,
			nama,
			deskripsi,
			is_active
		})),
		addOns: addOns.map(({ id, nama, harga, is_active, price_token }) => ({
			id,
			nama,
			harga: Number(harga),
			is_active,
			price_token
		})),
		products: products.map(
			({
				id,
				nama,
				harga,
				harga_jumbo,
				kategori_id,
				tipe,
				gambar,
				deskripsi,
				ekstra_ids,
				is_active,
				price_token
			}) => ({
				id,
				nama,
				harga: Number(harga),
				harga_jumbo: harga_jumbo == null ? null : Number(harga_jumbo),
				kategori_id,
				tipe,
				gambar,
				deskripsi,
				ekstra_ids,
				is_active,
				price_token
			})
		)
	};
}

export async function prepareKioskCatalog(
	platform: App.Platform | undefined,
	branch: BranchContext
) {
	const hub = platform?.env.REALTIME_HUB;
	if (!hub) throw new DomainError(503, 'Layanan katalog kios belum tersedia.');
	try {
		// The coordinator worker signs its own catalog with its isolated POS_PRICE_SIGNING_KEY.
		const response = await hub.get(hub.idFromName('cashier:' + branch)).fetch(
			new Request('https://cashier.internal/device/refresh-pilot-catalog', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ branch }),
				signal: AbortSignal.timeout(8000)
			})
		);
		if (!response.ok) throw new Error('Snapshot kios tidak terkonfirmasi');
		const outcome = await response.json();
		if (outcome?.ok !== true || !['updated', 'unchanged'].includes(outcome.status))
			throw new Error('Snapshot kios tidak terkonfirmasi');
	} catch {
		throw new DomainError(
			503,
			'Katalog kios belum bisa disiapkan. Pastikan database pusat tersedia dan coba lagi.'
		);
	}
}
