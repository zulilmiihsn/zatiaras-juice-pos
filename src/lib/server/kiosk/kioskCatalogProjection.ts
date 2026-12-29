import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { BranchContext } from '../branchResolver';
import { DELETED_PRODUCT_TYPE } from './kioskInventory';
import type { KioskProdukUpdateFields } from './kioskCatalogParse';
import type { KioskCatalogRecord } from './kioskCatalogRecord';

function buildUpdateStatements(
	db: D1Database,
	branch: BranchContext,
	target: { id?: string; ids?: string[]; kategori_id?: string },
	fields: KioskProdukUpdateFields
): D1PreparedStatement[] {
	const assignments: string[] = [];
	const params: unknown[] = [];
	if (fields.nama !== undefined) {
		assignments.push('nama = ?');
		params.push(fields.nama);
	}
	if (fields.harga !== undefined) {
		assignments.push('harga = ?');
		params.push(fields.harga);
	}
	if (fields.harga_jumbo !== undefined) {
		assignments.push('harga_jumbo = ?');
		params.push(fields.harga_jumbo);
	}
	if (fields.gambar !== undefined) {
		assignments.push('gambar = ?');
		params.push(fields.gambar);
	}
	if (fields.kategori_id !== undefined) {
		assignments.push('kategori_id = ?');
		params.push(fields.kategori_id);
	}
	if (fields.tipe !== undefined) {
		assignments.push('tipe = ?');
		params.push(fields.tipe);
	}
	if (fields.deskripsi !== undefined) {
		assignments.push('deskripsi = ?');
		params.push(fields.deskripsi);
	}
	if (fields.ekstra_ids !== undefined) {
		assignments.push('ekstra_ids = ?');
		params.push(JSON.stringify(fields.ekstra_ids));
	}
	if (fields.is_active !== undefined) {
		assignments.push('is_active = ?');
		params.push(fields.is_active);
	}
	if (fields.updated_at !== undefined) {
		assignments.push('updated_at = ?');
		params.push(fields.updated_at);
	}
	if (assignments.length === 0) return [];
	const setSql = assignments.join(', ');
	if (target.id !== undefined) {
		return [
			db
				.prepare(`UPDATE produk SET ${setSql} WHERE cabang_id = ? AND id = ?`)
				.bind(...params, branch, target.id)
		];
	}
	if (target.ids !== undefined && target.ids.length > 0) {
		const marks = target.ids.map(() => '?').join(',');
		return [
			db
				.prepare(`UPDATE produk SET ${setSql} WHERE cabang_id = ? AND id IN (${marks})`)
				.bind(...params, branch, ...target.ids)
		];
	}
	if (target.kategori_id !== undefined) {
		return [
			db
				.prepare(`UPDATE produk SET ${setSql} WHERE cabang_id = ? AND kategori_id = ?`)
				.bind(...params, branch, target.kategori_id)
		];
	}
	return [];
}

/** Projects a durable coordinator catalog mutation into D1 inside an atomic permit batch. */
export async function projectKioskCatalog(
	db: D1Database,
	branch: BranchContext,
	record: KioskCatalogRecord
) {
	const { command } = record;
	const statements: D1PreparedStatement[] = [];
	if (command.action === 'insert') {
		for (const row of command.rows) {
			statements.push(
				db
					.prepare(
						`INSERT INTO produk (
							id, cabang_id, nama, harga, harga_jumbo, stok, lacak_stok, lacak_bahan,
							gambar, kategori_id, tipe, deskripsi, ekstra_ids, is_active, created_at, updated_at
						) VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?)
						ON CONFLICT(id) DO UPDATE SET
							nama = excluded.nama,
							harga = excluded.harga,
							harga_jumbo = excluded.harga_jumbo,
							gambar = excluded.gambar,
							kategori_id = excluded.kategori_id,
							tipe = excluded.tipe,
							deskripsi = excluded.deskripsi,
							ekstra_ids = excluded.ekstra_ids,
							is_active = excluded.is_active,
							updated_at = excluded.updated_at
						WHERE produk.cabang_id = excluded.cabang_id`
					)
					.bind(
						row.id,
						branch,
						row.nama,
						row.harga,
						row.harga_jumbo,
						row.gambar,
						row.kategori_id,
						row.tipe,
						row.deskripsi,
						JSON.stringify(row.ekstra_ids),
						row.is_active,
						row.created_at,
						row.updated_at
					)
			);
		}
	} else if (command.action === 'update') {
		statements.push(...buildUpdateStatements(db, branch, command.target, command.fields));
	} else if (command.action === 'recipe') {
		// Replace-all dalam satu batch permit: resep lama dan baru tidak pernah terlihat bersamaan.
		statements.push(
			...buildUpdateStatements(db, branch, { id: command.produk_id }, command.fields),
			db
				.prepare('DELETE FROM resep_produk WHERE cabang_id = ? AND produk_id = ?')
				.bind(branch, command.produk_id)
		);
		for (const row of command.rows) {
			statements.push(
				db
					.prepare(
						`INSERT INTO resep_produk (
							id, cabang_id, produk_id, bahan_id, porsi,
							jumlah_per_item, satuan_resep, jumlah_dasar_per_item, created_at, updated_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
					)
					.bind(
						row.id,
						branch,
						command.produk_id,
						row.bahan_id,
						row.porsi,
						row.jumlah_per_item,
						row.satuan_resep,
						row.jumlah_dasar_per_item,
						command.fields.updated_at,
						command.fields.updated_at
					)
			);
		}
	} else if (command.action === 'deactivate') {
		statements.push(
			db
				.prepare(
					'UPDATE produk SET is_active = 0, tipe = ?, updated_at = ? WHERE cabang_id = ? AND id = ?'
				)
				.bind(DELETED_PRODUCT_TYPE, command.updated_at, branch, command.id)
		);
	}
	if (statements.length === 0) return;
	await db.batch([
		db.prepare('INSERT INTO kiosk_inventory_projection_permit (cabang_id) VALUES (?)').bind(branch),
		...statements,
		db.prepare('DELETE FROM kiosk_inventory_projection_permit WHERE cabang_id = ?').bind(branch)
	]);
}
