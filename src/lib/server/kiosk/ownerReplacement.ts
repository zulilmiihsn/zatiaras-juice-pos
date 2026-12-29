import { getD1Database, type BranchContext } from '../branchResolver';
import { DomainError } from '../domainError';
import { hasKioskFence } from './kioskFence';
import { publicKioskProduct, readKioskCatalog } from './kioskCatalog';
import { buildKioskCatalog } from './prepareKioskCatalog';
import { replaceKioskSale } from './kioskSale';

async function replacementDatabase(platform: App.Platform | undefined, branch: BranchContext) {
	const db = getD1Database(platform?.env, branch);
	if (!(await hasKioskFence(db, branch)))
		throw new DomainError(409, 'Cabang ini belum memakai kasir terpusat.');
	return db;
}

/** Never send price tokens or the private coordinator snapshot to the device. */
export async function replacementCatalog(
	platform: App.Platform | undefined,
	branch: BranchContext
) {
	await replacementDatabase(platform, branch);
	const catalog = await buildKioskCatalog(platform, branch);
	const products = readKioskCatalog(catalog, branch, Date.now());
	if (!products?.length)
		throw new DomainError(503, 'Katalog belum tersedia. Muat ulang sebelum mencatat koreksi.');
	return {
		branch,
		products: products.map(publicKioskProduct),
		catalogExpiresAt: Date.parse(catalog.expires_at)
	};
}

export async function submitReplacement(
	platform: App.Platform | undefined,
	branch: BranchContext,
	actorId: string,
	input: unknown
) {
	if (!input || typeof input !== 'object' || Array.isArray(input))
		throw new DomainError(400, 'Data koreksi tidak valid.');
	const { cashierId, sale, corrected, reason } = input as Record<string, unknown>;
	if (
		typeof cashierId !== 'string' ||
		!cashierId.trim() ||
		cashierId.trim() !== cashierId ||
		cashierId.length > 128 ||
		!sale ||
		!corrected ||
		typeof reason !== 'string' ||
		!reason.trim() ||
		Object.keys(input).some((key) => !['cashierId', 'sale', 'corrected', 'reason'].includes(key))
	)
		throw new DomainError(
			400,
			'Periksa kasir, transaksi asal, transaksi pengganti dan alasan koreksi.'
		);
	const db = await replacementDatabase(platform, branch);
	const cashier = await db
		.prepare("SELECT id FROM profil WHERE cabang_id = ? AND id = ? AND role = 'kasir' LIMIT 1")
		.bind(branch, cashierId)
		.first<{ id: string }>();
	if (cashier?.id !== cashierId)
		throw new DomainError(404, 'Kasir asal tidak ditemukan di cabang ini.');
	return replaceKioskSale(platform, branch, actorId, cashierId, {
		sale,
		corrected,
		reason: reason.trim()
	});
}
