import { and, asc, desc, eq, notExists, type SQL } from 'drizzle-orm';
import { bahan, bahanMutasi } from '$lib/database/schema';
import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from '$lib/server/branchResolver';
import { getDb, getRawDb, publish, auditDataChange } from '$lib/server/dataApiHelpers';
import { DomainError } from '$lib/server/domainError';
import { finiteNumber, pickColumns, sanitizeUpdatePayload } from '$lib/server/payloadFields';
import { loadStockPolicy } from '$lib/server/stock/stockPolicy';
import { calculateEffectiveUnitCost } from '$lib/utils/ingredientCost';

export type Database = ReturnType<typeof getDb>;
export type SessionUser = App.Locals['authSession'];

function nonNegativeNumber(value: unknown, label: string): number {
	const parsed = value == null ? 0 : finiteNumber(value);
	if (parsed === null || parsed < 0) throw new DomainError(400, `${label} tidak valid`);
	return parsed;
}

/** Yield 1–100%; kosong = 100, bukan angka = ditolak (dulu diam-diam menjadi NaN). */
function yieldPercent(value: unknown): number {
	if (value == null || value === '') return 100;
	const parsed = finiteNumber(value);
	if (parsed === null) throw new DomainError(400, 'Yield tidak valid');
	return Math.min(100, Math.max(1, parsed));
}

const BAHAN_SELECT_COLUMNS = {
	id: bahan.id,
	cabang_id: bahan.cabang_id,
	nama: bahan.nama,
	satuan: bahan.satuan,
	tipe_satuan: bahan.tipe_satuan,
	isi_per_kemasan: bahan.isi_per_kemasan,
	satuan_beli: bahan.satuan_beli,
	kategori: bahan.kategori,
	stok_saat_ini: bahan.stok_saat_ini,
	ambang_stok: bahan.ambang_stok,
	yield_persen: bahan.yield_persen,
	biaya_per_satuan: bahan.biaya_per_satuan,
	jumlah_beli_terakhir: bahan.jumlah_beli_terakhir,
	biaya_beli_terakhir: bahan.biaya_beli_terakhir,
	is_active: bahan.is_active,
	created_at: bahan.created_at,
	updated_at: bahan.updated_at
};

// Kolom internal server (request_fingerprint) sengaja tidak diproyeksikan; operation_key tetap disertakan untuk jejak idempotency kulakan.
const BAHAN_MUTASI_SELECT_COLUMNS = {
	id: bahanMutasi.id,
	cabang_id: bahanMutasi.cabang_id,
	bahan_id: bahanMutasi.bahan_id,
	delta_jumlah: bahanMutasi.delta_jumlah,
	stok_setelah: bahanMutasi.stok_setelah,
	sumber: bahanMutasi.sumber,
	referensi_id: bahanMutasi.referensi_id,
	operation_key: bahanMutasi.operation_key,
	catatan: bahanMutasi.catatan,
	dibuat_oleh: bahanMutasi.dibuat_oleh,
	created_at: bahanMutasi.created_at
};

/** Kolom bahan yang boleh diisi form; biaya per satuan dihitung server. */
const BAHAN_INPUT_COLUMNS = [
	'id',
	'cabang_id',
	'nama',
	'satuan',
	'tipe_satuan',
	'isi_per_kemasan',
	'satuan_beli',
	'kategori',
	'stok_saat_ini',
	'ambang_stok',
	'yield_persen',
	'jumlah_beli_terakhir',
	'biaya_beli_terakhir',
	'is_active'
] as const;

function bahanName(value: unknown): string {
	const nama = typeof value === 'string' ? value.trim() : '';
	if (!nama || nama.length > 120)
		throw new DomainError(400, 'Nama bahan wajib diisi (maksimal 120 karakter)');
	return nama;
}

/**
 * Mengambil daftar data bahan baku berdasarkan cabang.
 */
export async function getBahanList(db: Database, branch: string, limit: number) {
	return db
		.select(BAHAN_SELECT_COLUMNS)
		.from(bahan)
		.where(eq(bahan.cabang_id, branch))
		.orderBy(asc(bahan.nama))
		.limit(limit);
}

/**
 * Menyisipkan bahan baku baru dengan kalkulasi biaya beli dan biaya per satuan.
 */
export async function insertBahanRows(
	db: Database,
	rawDb: D1Database,
	branch: string,
	session: SessionUser,
	platform: App.Platform | undefined,
	payload: Array<Record<string, unknown>>
) {
	const rows = payload.map((row) => {
		const purchaseQuantity = nonNegativeNumber(row.jumlah_beli_terakhir, 'Jumlah porsi');
		const purchaseCost = nonNegativeNumber(row.biaya_beli_terakhir, 'Biaya beli');
		const yieldVal = yieldPercent(row.yield_persen);
		return {
			...pickColumns(row, BAHAN_INPUT_COLUMNS),
			nama: bahanName(row.nama),
			satuan: row.satuan || 'gram',
			tipe_satuan: row.tipe_satuan ? String(row.tipe_satuan).trim() : 'berat',
			isi_per_kemasan: nonNegativeNumber(row.isi_per_kemasan, 'Isi kemasan') || 1,
			satuan_beli: row.satuan_beli ? String(row.satuan_beli).trim() : null,
			kategori: row.kategori ? String(row.kategori).trim() : 'Bahan Baku',
			stok_saat_ini: nonNegativeNumber(row.stok_saat_ini, 'Stok'),
			ambang_stok: nonNegativeNumber(row.ambang_stok, 'Minimum stok'),
			yield_persen: yieldVal,
			biaya_per_satuan: calculateEffectiveUnitCost(purchaseCost, purchaseQuantity, yieldVal),
			jumlah_beli_terakhir: purchaseQuantity,
			biaya_beli_terakhir: purchaseCost
		};
	}) as Array<typeof bahan.$inferInsert>;

	await db.insert(bahan).values(rows as (typeof bahan.$inferInsert)[]);
	await publish(platform, branch, 'bahan', 'insert', { id: rows[0]?.id });
	await auditDataChange(rawDb, branch, session, 'bahan', 'insert', rows[0]?.id, {
		count: rows.length
	});
	return { ok: true, data: rows };
}

/**
 * Memperbarui data bahan dan menghitung ulang biaya per satuan bila komponen biaya berubah.
 */
export async function updateBahanRow(
	db: Database,
	rawDb: D1Database,
	branch: string,
	session: SessionUser,
	platform: App.Platform | undefined,
	id: string,
	payload: Record<string, unknown>
) {
	const safePayload = sanitizeUpdatePayload(pickColumns(payload, BAHAN_INPUT_COLUMNS));
	// Saldo bukan metadata: PATCH tak boleh menulis stok_saat_ini —
	// form basi akan menghapus mutasi checkout bersamaan. Saldo eksplisit hanya
	// lewat mutasi atomik / purchase / rekonsiliasi. Stok awal tetap via create.
	if ('stok_saat_ini' in safePayload) {
		throw new DomainError(
			400,
			'Saldo bahan hanya lewat mutasi stok atau rekonsiliasi, bukan edit bahan'
		);
	}
	const current = await db
		.select({
			jumlah_beli_terakhir: bahan.jumlah_beli_terakhir,
			biaya_beli_terakhir: bahan.biaya_beli_terakhir,
			yield_persen: bahan.yield_persen
		})
		.from(bahan)
		.where(and(eq(bahan.cabang_id, branch), eq(bahan.id, String(id))))
		.get();
	if (!current) throw new DomainError(404, 'Bahan tidak ditemukan');

	if ('nama' in safePayload) safePayload.nama = bahanName(safePayload.nama);
	if ('biaya_beli_terakhir' in safePayload) {
		safePayload.biaya_beli_terakhir = nonNegativeNumber(
			safePayload.biaya_beli_terakhir,
			'Biaya beli'
		);
	}
	if ('kategori' in safePayload && safePayload.kategori !== undefined) {
		safePayload.kategori = safePayload.kategori
			? String(safePayload.kategori).trim()
			: 'Bahan Baku';
	}
	if ('stok_saat_ini' in safePayload)
		safePayload.stok_saat_ini = nonNegativeNumber(safePayload.stok_saat_ini, 'Stok');
	if ('ambang_stok' in safePayload) {
		safePayload.ambang_stok = nonNegativeNumber(safePayload.ambang_stok, 'Minimum stok');
	}
	if ('jumlah_beli_terakhir' in safePayload) {
		safePayload.jumlah_beli_terakhir = nonNegativeNumber(
			safePayload.jumlah_beli_terakhir,
			'Jumlah porsi'
		);
	}
	if ('tipe_satuan' in safePayload && safePayload.tipe_satuan !== undefined) {
		safePayload.tipe_satuan = String(safePayload.tipe_satuan).trim();
	}
	if ('isi_per_kemasan' in safePayload) {
		safePayload.isi_per_kemasan =
			nonNegativeNumber(safePayload.isi_per_kemasan, 'Isi kemasan') || 1;
	}
	if ('satuan_beli' in safePayload && safePayload.satuan_beli !== undefined) {
		safePayload.satuan_beli = safePayload.satuan_beli
			? String(safePayload.satuan_beli).trim()
			: null;
	}
	if ('yield_persen' in safePayload && safePayload.yield_persen !== undefined) {
		safePayload.yield_persen = yieldPercent(safePayload.yield_persen);
	}

	const costInputsChanged = ['jumlah_beli_terakhir', 'biaya_beli_terakhir', 'yield_persen'].some(
		(key) => key in safePayload
	);
	delete safePayload.biaya_per_satuan;
	if (costInputsChanged) {
		const purchaseQuantity = Number(
			safePayload.jumlah_beli_terakhir ?? current.jumlah_beli_terakhir
		);
		const purchaseCost = Number(safePayload.biaya_beli_terakhir ?? current.biaya_beli_terakhir);
		const yieldPercent = Number(safePayload.yield_persen ?? current.yield_persen ?? 100);
		safePayload.biaya_per_satuan = calculateEffectiveUnitCost(
			purchaseCost,
			purchaseQuantity,
			yieldPercent
		);
	}

	await db
		.update(bahan)
		.set(safePayload)
		.where(and(eq(bahan.cabang_id, branch), eq(bahan.id, String(id))));
	await publish(platform, branch, 'bahan', 'update', { id });
	await auditDataChange(rawDb, branch, session, 'bahan', 'update', id, {
		fields: Object.keys(payload)
	});
	return { ok: true };
}

/**
 * Menolak penghapusan bahan yang dipakai resep aktif atau memiliki riwayat stok.
 */
export async function deleteBahanRow(
	db: Database,
	rawDb: D1Database,
	branch: string,
	session: SessionUser,
	platform: App.Platform | undefined,
	id: string
) {
	// Hanya resep milik produk yang masih ada; resep yatim dari hapus produk lama tak memblokir.
	const used = await rawDb
		.prepare(
			`SELECT rp.id FROM resep_produk rp
			 JOIN produk p ON p.cabang_id = rp.cabang_id AND p.id = rp.produk_id
			 WHERE rp.cabang_id = ? AND rp.bahan_id = ? LIMIT 1`
		)
		.bind(branch, id)
		.first();
	if (used) throw new DomainError(409, 'Bahan masih dipakai di resep menu');

	// Periksa riwayat pada pernyataan hapus yang sama; FK menjaga insert paralel sesudahnya.
	const deleted = await db
		.delete(bahan)
		.where(
			and(
				eq(bahan.cabang_id, branch),
				eq(bahan.id, id),
				notExists(
					db
						.select({ id: bahanMutasi.id })
						.from(bahanMutasi)
						.where(and(eq(bahanMutasi.cabang_id, branch), eq(bahanMutasi.bahan_id, id)))
				)
			)
		)
		.returning({ id: bahan.id });
	if (!deleted.length) {
		const history = await rawDb
			.prepare('SELECT id FROM bahan_mutasi WHERE cabang_id = ? AND bahan_id = ? LIMIT 1')
			.bind(branch, id)
			.first();
		if (history) throw new DomainError(409, 'Bahan memiliki riwayat stok dan tidak dapat dihapus');
	}
	await publish(platform, branch, 'bahan', 'delete', { id });
	await auditDataChange(rawDb, branch, session, 'bahan', 'delete', id);
	return { ok: true };
}

/**
 * Mengambil daftar riwayat mutasi stok bahan.
 */
export async function getBahanMutasiList(
	db: Database,
	branch: string,
	bahanId: string | null,
	limit: number
) {
	const filters: SQL[] = [eq(bahanMutasi.cabang_id, branch)];
	if (bahanId) filters.push(eq(bahanMutasi.bahan_id, bahanId));

	return db
		.select(BAHAN_MUTASI_SELECT_COLUMNS)
		.from(bahanMutasi)
		.where(and(...filters))
		.orderBy(desc(bahanMutasi.created_at))
		.limit(limit);
}

/**
 * Mencatat mutasi bahan dan memperbarui stok bahan saat ini secara atomik (batch D1).
 */
export async function recordBahanMutasi(
	rawDb: D1Database,
	branch: string,
	session: SessionUser,
	platform: App.Platform | undefined,
	row: Record<string, unknown>
) {
	const bahanId = String(row.bahan_id || '');
	const quantityDelta = Number(row.delta_jumlah || 0);
	if (!bahanId || !Number.isFinite(quantityDelta) || quantityDelta === 0) {
		throw new DomainError(400, 'Mutasi bahan tidak valid');
	}

	const item = (await rawDb
		.prepare(`SELECT id FROM bahan WHERE cabang_id = ? AND id = ? LIMIT 1`)
		.bind(branch, bahanId)
		.first()) as { id: string } | null;
	if (!item) throw new DomainError(404, 'Bahan tidak ditemukan');

	const now = new Date().toISOString();
	try {
		await rawDb.batch([
			rawDb
				.prepare(
					`UPDATE bahan
					 SET stok_saat_ini = COALESCE(stok_saat_ini, 0) + ?, updated_at = ?
					 WHERE cabang_id = ? AND id = ?`
				)
				.bind(quantityDelta, now, branch, bahanId),
			rawDb
				.prepare(
					`INSERT INTO bahan_mutasi (
						id, cabang_id, bahan_id, delta_jumlah, stok_setelah, sumber,
						referensi_id, catatan, dibuat_oleh, created_at
					)
					VALUES (
						?, ?, ?, ?,
						(SELECT stok_saat_ini FROM bahan WHERE cabang_id = ? AND id = ?),
						?, ?, ?, ?, ?
					)`
				)
				.bind(
					row.id,
					branch,
					bahanId,
					quantityDelta,
					branch,
					bahanId,
					'manual', // 'pos' dan 'void' menentukan stok kembali saat pembatalan; hanya server yang menulisnya.
					row.referensi_id == null ? null : String(row.referensi_id),
					row.catatan == null ? null : String(row.catatan).slice(0, 160),
					session?.username || session?.userId || null,
					now
				)
		]);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (message.includes('CHECK') || message.includes('INSUFFICIENT_INGREDIENT')) {
			throw new DomainError(409, 'Stok bahan tidak mencukupi');
		}
		throw error;
	}

	await publish(platform, branch, 'bahan_mutasi', 'insert', { id: row.id as string });
	await publish(platform, branch, 'bahan', 'update', { id: bahanId });
	await auditDataChange(rawDb, branch, session, 'bahan_mutasi', 'insert', row.id as string, {
		bahan_id: bahanId,
		delta_jumlah: quantityDelta
	});

	return { ok: true, data: [row] };
}

// KENAPA: route HTTP hanya boleh auth + parse + respons; resolusi DB milik
// boundary server agar route tidak masuk allowlist import DB langsung.
export function getBahanMutasiListForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	bahanId: string | null,
	limit: number
) {
	return getBahanMutasiList(getDb(platform, branch), branch, bahanId, limit);
}

export async function recordBahanMutasiForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	row: Record<string, unknown>
) {
	const rawDb = getRawDb(platform, branch);
	const policy = await loadStockPolicy(rawDb, branch);
	if (policy.mode === 'ignored') {
		throw new DomainError(
			409,
			'Mutasi stok manual dijeda. Gunakan alur rekonsiliasi untuk menyesuaikan stok.'
		);
	}
	return recordBahanMutasi(rawDb, branch, session, platform, row);
}

export function getBahanListForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	limit: number
) {
	return getBahanList(getDb(platform, branch), branch, limit);
}

export async function insertBahanRowsForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	rows: Array<Record<string, unknown>>
) {
	const rawDb = getRawDb(platform, branch);
	const policy = await loadStockPolicy(rawDb, branch);
	if (policy.mode === 'ignored') {
		for (const row of rows) {
			const stokAwal = Number(row.stok_saat_ini ?? 0);
			if (Number.isFinite(stokAwal) && stokAwal !== 0) {
				throw new DomainError(409, 'Stok awal bahan harus 0 saat monitoring nonaktif');
			}
			if (row.ambang_stok !== undefined && row.ambang_stok !== null) {
				throw new DomainError(409, 'Ambang stok tidak dapat diatur saat monitoring nonaktif');
			}
			row.stok_saat_ini = 0;
		}
	}
	return insertBahanRows(getDb(platform, branch), rawDb, branch, session, platform, rows);
}

export async function updateBahanRowForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	id: string,
	payload: Record<string, unknown>
) {
	const rawDb = getRawDb(platform, branch);
	const policy = await loadStockPolicy(rawDb, branch);
	if (policy.mode === 'ignored') {
		if ('stok_saat_ini' in payload || 'ambang_stok' in payload) {
			throw new DomainError(
				409,
				'Saldo stok hanya dapat diubah lewat rekonsiliasi saat monitoring nonaktif'
			);
		}
	}
	return updateBahanRow(getDb(platform, branch), rawDb, branch, session, platform, id, payload);
}

export function deleteBahanRowForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	id: string
) {
	return deleteBahanRow(
		getDb(platform, branch),
		getRawDb(platform, branch),
		branch,
		session,
		platform,
		id
	);
}
