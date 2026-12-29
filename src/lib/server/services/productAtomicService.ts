import type { D1PreparedStatement } from '@cloudflare/workers-types';
import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from '$lib/server/branchResolver';
import { isRecipeVersion, MAX_RESEP_ROWS, recipeVersion } from '../../utils/recipeVersion';
import { getRawDb, publish, auditDataChange } from '$lib/server/dataApiHelpers';
import { loadStockPolicy } from '$lib/server/stock/stockPolicy';
import { DomainError } from '$lib/server/domainError';
import { hasKioskFence } from '$lib/server/kiosk/kioskFence';
import { publishBranchEvent } from '$lib/server/realtimePublisher';
import { requestKioskCatalogCommand } from '$lib/server/kiosk/kioskCatalogCommand';
import {
	assertCatalogFields,
	insertProdukRowsForBranch,
	updateProdukForBranch
} from './catalogService';

export type SessionUser = App.Locals['authSession'];

interface AtomicProductInput {
	id?: string | null;
	nama: string;
	harga: number;
	harga_jumbo?: number | null;
	kategori_id?: string | null;
	tipe?: string | null;
	stok?: number | null;
	lacak_stok?: boolean | number;
	lacak_bahan?: boolean | number;
	ekstra_ids?: string | Array<string | number> | null;
	gambar?: string | null;
	is_active?: boolean | number;
}

interface AtomicRecipeInput {
	bahan_id: string;
	porsi?: string | null;
	jumlah_per_item: number;
	satuan_resep?: string | null;
	jumlah_dasar_per_item?: number;
}

// Bandingkan semua ID, termasuk perubahan satu baris lewat API resep lama.
// JSON menjaga batas ID meski data lama memuat koma atau ID kosong.
const RECIPE_IDS_SQL = `SELECT json_group_array(id) FROM (
	SELECT id FROM resep_produk WHERE cabang_id = ? AND produk_id = ?
	ORDER BY id COLLATE BINARY LIMIT ${MAX_RESEP_ROWS + 1}
)`;

export interface SaveAtomicBody {
	branch?: string;
	expected_recipe_version?: string;
	produk: AtomicProductInput;
	resep?: AtomicRecipeInput[];
}

export class SaveAtomicError extends DomainError {
	constructor(status: number, message: string) {
		super(status, message);
		this.name = 'SaveAtomicError';
	}
}

/**
 * Simpan produk + resep atomik (produk insert/update + hapus resep lama +
 * insert resep baru dalam satu batch). Saldo edit TIDAK PERNAH ditulis dari
 * payload form.
 */
export async function saveProductAtomic(
	rawDb: D1Database,
	branch: BranchContext,
	session: SessionUser,
	platform: App.Platform | undefined,
	body: SaveAtomicBody | null | undefined
) {
	const fail = (status: number, message: string): never => {
		throw new SaveAtomicError(status, message);
	};

	if (!body?.produk || !body.produk.nama) {
		fail(400, 'Data produk tidak lengkap');
	}

	const rawRecipes = Array.isArray(body!.resep) ? body!.resep : [];
	if (rawRecipes.length > MAX_RESEP_ROWS)
		fail(400, `Maksimal ${MAX_RESEP_ROWS} baris resep reguler dan jumbo.`);
	const expectedVersion = body!.expected_recipe_version;
	const stale = 'Versi resep tidak sesuai. Buka kembali menu sebelum menyimpan.';
	const prod = body!.produk;
	const productId = prod.id || crypto.randomUUID();
	const isEdit = Boolean(prod.id);
	const now = new Date().toISOString();

	const harga = Math.max(0, Number(prod.harga || 0));
	const hargaJumbo =
		prod.harga_jumbo !== null &&
		prod.harga_jumbo !== undefined &&
		Number.isFinite(Number(prod.harga_jumbo))
			? Math.max(0, Number(prod.harga_jumbo))
			: null;
	// Stok awal hanya untuk produk baru. Pada edit, saldo TIDAK PERNAH ditulis
	// dari payload form: checkout bersamaan bisa menurunkannya
	// sesudah form dibuka; penyesuaian disengaja lewat rekonsiliasi/ledger.
	let stok =
		prod.stok !== null && prod.stok !== undefined && Number.isFinite(Number(prod.stok))
			? Number(prod.stok)
			: null;
	let lacakStok = Boolean(prod.lacak_stok);
	const lacakBahan = Boolean(prod.lacak_bahan);
	let isActive = prod.is_active !== undefined ? Boolean(prod.is_active) : true;
	const tipe = prod.tipe ? String(prod.tipe).trim().toLowerCase() : 'minuman';

	const ekstraIdsJson = Array.isArray(prod.ekstra_ids)
		? JSON.stringify(prod.ekstra_ids)
		: typeof prod.ekstra_ids === 'string' && prod.ekstra_ids.trim()
			? prod.ekstra_ids
			: '[]';

	// Saldo + flag kini dibaca sekali: untuk respons edit (saldo aktual, bukan
	// payload basi) dan guard lacak di mode ignored.
	let existingStok: number | null = null;
	let existingLacak: boolean | null = null;
	let existingLacakBahan = false;
	if (expectedVersion !== undefined && !isRecipeVersion(expectedVersion)) fail(409, stale);
	const expectedIds = JSON.stringify(expectedVersion ? expectedVersion.split(',') : []);
	if (isEdit) {
		const current = (await rawDb
			.prepare(
				`SELECT stok, lacak_stok, lacak_bahan, is_active,
					(${RECIPE_IDS_SQL}) AS recipe_version
					FROM produk WHERE cabang_id = ? AND id = ? LIMIT 1`
			)
			.bind(branch, productId, branch, productId)
			.first()) as {
			recipe_version: string;
			stok?: number | null;
			lacak_stok?: number | null;
			lacak_bahan?: number | null;
			is_active?: number | null;
		} | null;
		if (!current) fail(404, 'Produk tidak ditemukan di cabang ini.');
		if (current) {
			if (
				(current.lacak_bahan || lacakBahan || current.recipe_version !== '[]') &&
				(expectedVersion === undefined || expectedIds !== current.recipe_version)
			)
				fail(409, stale);
			existingStok = current.stok ?? null;
			existingLacak = current.lacak_stok == null ? null : Boolean(current.lacak_stok);
			existingLacakBahan = Boolean(current.lacak_bahan);
			// Form edit tidak mengirim status; menu yang ditandai habis tidak boleh tersedia lagi diam-diam.
			if (prod.is_active === undefined) isActive = current.is_active !== 0;
		}
	}

	const stockPolicy = await loadStockPolicy(rawDb, branch);
	if (stockPolicy.mode === 'ignored' && isEdit) {
		if (existingLacak !== null && lacakStok !== existingLacak) {
			fail(
				409,
				'Stok produk dijeda. Ubah harga, resep, atau metadata lain; saldo hanya lewat rekonsiliasi.'
			);
		}
	}

	if (stockPolicy.mode === 'ignored' && !isEdit) {
		stok = 0;
		lacakStok = false;
	}

	// Validate recipes when lacak_bahan is enabled
	if (lacakBahan && rawRecipes.length === 0) {
		fail(400, 'Produk dengan lacak bahan wajib memiliki minimal 1 resep bahan baku');
	}

	const normalizedRecipes: Array<{
		id: string;
		bahan_id: string;
		porsi: string;
		qty: number;
		satuanResep: string | null;
		baseQty: number;
	}> = [];

	if (lacakBahan && rawRecipes.length > 0) {
		const bahanIds = rawRecipes.map((r) => String(r?.bahan_id || '').trim()).filter(Boolean);
		if (bahanIds.length !== rawRecipes.length) {
			fail(400, 'Semua item resep wajib memiliki bahan_id');
		}

		// Verify that all ingredients exist in the active branch
		const uniqueIds = [...new Set(bahanIds)];
		const validBahanRows = (await rawDb
			.prepare(
				`SELECT id FROM bahan WHERE cabang_id = ? AND is_active = 1 AND id IN (SELECT value FROM json_each(?))`
			)
			.bind(branch, JSON.stringify(uniqueIds))
			.all()) as { results?: Array<{ id: string }> };

		const validBahanSet = new Set((validBahanRows.results || []).map((r) => String(r.id)));
		for (const bid of uniqueIds) {
			if (!validBahanSet.has(bid)) {
				fail(400, `Bahan baku dengan ID ${bid} tidak ditemukan di cabang ${branch}`);
			}
		}

		const seenRecipeKeys = new Set<string>();
		for (const r of rawRecipes) {
			const bahanId = String(r.bahan_id || '').trim();
			const qty = Number(r.jumlah_per_item);
			const baseQty = Number(r.jumlah_dasar_per_item ?? qty);

			if (!Number.isFinite(qty) || qty <= 0) {
				fail(400, `Takaran resep untuk bahan ${bahanId} harus lebih besar dari 0`);
			}
			if (!Number.isFinite(baseQty) || baseQty <= 0) {
				fail(400, `Takaran dasar resep untuk bahan ${bahanId} harus lebih besar dari 0`);
			}

			const porsi = r.porsi ? String(r.porsi).trim().toLowerCase() : 'reguler';
			if (porsi !== 'reguler' && porsi !== 'jumbo') {
				fail(400, `Porsi resep tidak valid (harus reguler atau jumbo): ${porsi}`);
			}

			const recipeKey = `${bahanId}:${porsi}`;
			if (seenRecipeKeys.has(recipeKey)) {
				fail(400, `Resep duplikat untuk bahan ${bahanId} pada porsi ${porsi}`);
			}
			seenRecipeKeys.add(recipeKey);

			const recipeId = crypto.randomUUID();
			const satuanResep = r.satuan_resep ? String(r.satuan_resep).trim() : null;

			normalizedRecipes.push({
				id: recipeId,
				bahan_id: bahanId,
				porsi,
				qty,
				satuanResep,
				baseQty
			});
		}
	}

	const recipe_version = recipeVersion(normalizedRecipes);
	const savedProduct = {
		id: productId,
		cabang_id: branch,
		nama: prod.nama.trim(),
		harga,
		harga_jumbo: hargaJumbo,
		kategori_id: prod.kategori_id || null,
		tipe,
		// Edit mengembalikan saldo aktual (payload stok basi diabaikan).
		stok: isEdit ? existingStok : stok,
		lacak_stok: lacakStok,
		lacak_bahan: lacakBahan,
		ekstra_ids: ekstraIdsJson,
		gambar: prod.gambar || null,
		is_active: isActive
	};

	// Cabang terkoordinasi menolak tulis langsung: menu dan resep lewat koordinator. Pelacakan
	// stok tetap terkunci karena saldonya dipegang koordinator.
	if (await hasKioskFence(rawDb, branch)) {
		if (lacakStok !== Boolean(existingLacak) || lacakBahan !== existingLacakBahan) {
			fail(
				409,
				'Pelacakan stok belum bisa diubah di cabang ini. Simpan ulang tanpa mengubah pelacakan.'
			);
		}
		const fields = {
			nama: savedProduct.nama,
			harga,
			harga_jumbo: hargaJumbo,
			kategori_id: savedProduct.kategori_id,
			tipe,
			ekstra_ids: ekstraIdsJson,
			gambar: savedProduct.gambar,
			...(prod.is_active === undefined ? {} : { is_active: isActive })
		};
		if (lacakBahan) {
			// Selalu dikirim (replace-all, idempoten): D1 bisa tertinggal dari outbox koordinator,
			// sehingga membandingkan dengan D1 bisa membuang perubahan yang belum terproyeksi.
			// Satu perintah untuk menu dan resep agar keduanya berhasil atau ditolak bersama.
			assertCatalogFields(fields, { requireName: true, requireHarga: true });
			const receipt = await requestKioskCatalogCommand(platform, branch, {
				action: 'recipe',
				expected_recipe_version: expectedVersion,
				produk_id: productId,
				rows: normalizedRecipes.map((r) => ({
					id: r.id,
					bahan_id: r.bahan_id,
					porsi: r.porsi,
					jumlah_per_item: r.qty,
					satuan_resep: r.satuanResep,
					jumlah_dasar_per_item: r.baseQty
				})),
				fields: { ...fields, updated_at: now }
			});
			await publishBranchEvent(platform?.env, branch, 'produk', 'update', { id: productId });
			await auditDataChange(rawDb, branch, session, 'produk', 'update', productId, {
				fields: Object.keys(fields),
				coordinated: true
			});
			await publishBranchEvent(platform?.env, branch, 'resep_produk', 'update', {
				transaction_id: productId
			});
			await auditDataChange(rawDb, branch, session, 'resep_produk', 'update', productId, {
				count: normalizedRecipes.length,
				coordinated: true
			});
			return {
				...receipt,
				recipe_version,
				data: { product: savedProduct, recipes: normalizedRecipes }
			};
		} else if (isEdit)
			await updateProdukForBranch(platform, branch, session, { id: productId }, fields);
		else await insertProdukRowsForBranch(platform, branch, session, [{ id: productId, ...fields }]);
		return { ok: true, data: { product: savedProduct, recipes: normalizedRecipes } };
	}

	const statements: D1PreparedStatement[] = [];

	if (isEdit) {
		// Ikuti guard batch migrasi D1. Overflow membatalkan seluruh batch bila versi berubah setelah preflight.
		statements.push(
			rawDb
				.prepare(
					`SELECT CASE WHEN ? = (${RECIPE_IDS_SQL}) THEN 1 ELSE abs(-9223372036854775808) END`
				)
				.bind(expectedIds, branch, productId)
		);
		statements.push(
			rawDb
				.prepare(
					`UPDATE produk SET
						nama = ?,
						harga = ?,
						harga_jumbo = ?,
						kategori_id = ?,
						tipe = ?,
						lacak_stok = ?,
						lacak_bahan = ?,
						ekstra_ids = ?,
						gambar = ?,
						is_active = ?,
						updated_at = ?
					WHERE cabang_id = ? AND id = ?`
				)
				.bind(
					prod.nama.trim(),
					harga,
					hargaJumbo,
					prod.kategori_id || null,
					tipe,
					lacakStok ? 1 : 0,
					lacakBahan ? 1 : 0,
					ekstraIdsJson,
					prod.gambar || null,
					isActive ? 1 : 0,
					now,
					branch,
					productId
				)
		);
	} else {
		statements.push(
			rawDb
				.prepare(
					`INSERT INTO produk (
						id, cabang_id, nama, harga, harga_jumbo, kategori_id, tipe, stok,
						lacak_stok, lacak_bahan, ekstra_ids, gambar, is_active, created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
				)
				.bind(
					productId,
					branch,
					prod.nama.trim(),
					harga,
					hargaJumbo,
					prod.kategori_id || null,
					tipe,
					stok,
					lacakStok ? 1 : 0,
					lacakBahan ? 1 : 0,
					ekstraIdsJson,
					prod.gambar || null,
					isActive ? 1 : 0,
					now,
					now
				)
		);
	}

	// Always clear existing recipes in the atomic batch
	statements.push(
		rawDb
			.prepare('DELETE FROM resep_produk WHERE cabang_id = ? AND produk_id = ?')
			.bind(branch, productId)
	);

	for (const r of normalizedRecipes) {
		statements.push(
			rawDb
				.prepare(
					`INSERT INTO resep_produk (
						id, cabang_id, produk_id, bahan_id, porsi,
						jumlah_per_item, satuan_resep, jumlah_dasar_per_item, created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
				)
				.bind(
					r.id,
					branch,
					productId,
					r.bahan_id,
					r.porsi,
					r.qty,
					r.satuanResep,
					r.baseQty,
					now,
					now
				)
		);
	}

	// Execute atomic batch
	try {
		await rawDb.batch(statements);
	} catch (error) {
		if (isEdit && error instanceof Error && /integer overflow/i.test(error.message))
			fail(409, stale);
		throw error;
	}

	// Publish realtime events
	await Promise.all([
		publish(platform, branch, 'produk', isEdit ? 'update' : 'insert', { id: productId }),
		publish(platform, branch, 'resep_produk', 'update', { transaction_id: productId })
	]);

	// Audit log
	await auditDataChange(rawDb, branch, session, 'produk', isEdit ? 'update' : 'insert', productId, {
		nama: prod.nama,
		harga,
		harga_jumbo: hargaJumbo,
		recipesCount: normalizedRecipes.length
	});

	return {
		ok: true,
		pending_sync: false,
		sequence: 0,
		recipe_version,
		data: {
			product: savedProduct,
			recipes: normalizedRecipes
		}
	};
}

// KENAPA: route HTTP hanya boleh auth + parse + respons; resolusi DB milik
// boundary server agar route tidak masuk allowlist import DB langsung.
export function saveProductAtomicForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	body: SaveAtomicBody | null | undefined
) {
	return saveProductAtomic(getRawDb(platform, branch), branch, session, platform, body);
}
