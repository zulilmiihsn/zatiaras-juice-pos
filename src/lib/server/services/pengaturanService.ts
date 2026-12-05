import { and, eq, isNull, sql } from 'drizzle-orm';
import { pengaturan } from '$lib/database/schema';
import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from '$lib/server/branchResolver';
import { getDb, getRawDb, publish, auditDataChange } from '$lib/server/dataApiHelpers';
import { sanitizeUpdatePayload } from '$lib/server/payloadFields';
import { DomainError } from '$lib/server/domainError';

export type Database = ReturnType<typeof getDb>;
export type SessionUser = App.Locals['authSession'];

const DETAIL_UPDATE_ALLOW = new Set([
	'nama_toko',
	'alamat',
	'telepon',
	'instagram',
	'ucapan',
	'halaman_terkunci'
]);

function containsPinFields(value: unknown): boolean {
	if (!value || typeof value !== 'object') return false;
	return Object.hasOwn(value, 'pin') || Object.hasOwn(value, 'pin_hash');
}

function containsProtectedDetailFields(value: unknown): boolean {
	if (!value || typeof value !== 'object') return false;
	return (
		Object.hasOwn(value, 'pin') ||
		Object.hasOwn(value, 'pin_hash') ||
		Object.hasOwn(value, 'kunci') ||
		Object.hasOwn(value, 'nilai') ||
		Object.hasOwn(value, 'pajak_config')
	);
}

const PENGATURAN_SELECT_COLUMNS = {
	id: pengaturan.id,
	cabang_id: pengaturan.cabang_id,
	kunci: pengaturan.kunci,
	nilai: pengaturan.nilai,
	halaman_terkunci: pengaturan.halaman_terkunci,
	nama_toko: pengaturan.nama_toko,
	alamat: pengaturan.alamat,
	telepon: pengaturan.telepon,
	instagram: pengaturan.instagram,
	ucapan: pengaturan.ucapan,
	created_at: pengaturan.created_at,
	updated_at: pengaturan.updated_at,
	// Hitung status PIN di SQL agar kolom pin dan pin_hash tidak pernah keluar dari DB.
	pinConfigured: sql<number>`CASE WHEN (${pengaturan.pin_hash} IS NOT NULL AND ${pengaturan.pin_hash} != '') OR (${pengaturan.pin} IS NOT NULL AND ${pengaturan.pin} != '' AND ${pengaturan.pin} != '1234') THEN 1 ELSE 0 END`
};

/**
 * Mengambil pengaturan cabang toko (1 baris utama per cabang, kunci IS NULL).
 */
export async function getPengaturan(db: Database, branch: string) {
	const rows = await db
		.select(PENGATURAN_SELECT_COLUMNS)
		.from(pengaturan)
		.where(and(eq(pengaturan.cabang_id, branch), isNull(pengaturan.kunci)))
		.limit(1);
	return rows.map(({ pinConfigured, ...row }) => ({
		...row,
		pinConfigured: Boolean(pinConfigured)
	}));
}

/**
 * Menyisipkan pengaturan toko dengan proteksi PIN.
 */
export async function insertPengaturanRows(
	db: Database,
	rawDb: D1Database,
	branch: string,
	session: SessionUser,
	platform: App.Platform | undefined,
	requestedRows: Array<Record<string, unknown>>
) {
	if (requestedRows.some(containsPinFields)) {
		throw new DomainError(400, 'PIN hanya dapat diubah melalui endpoint keamanan');
	}
	if (requestedRows.some(containsProtectedDetailFields)) {
		throw new DomainError(400, 'Kolom kunci/nilai/pajak hanya via endpoint khusus');
	}

	// Satu baris utama per cabang (index unik parsial idx_pengaturan_branch_main), jadi hanya
	// baris pertama yang dipakai. Klien (halaman Pengaturan Printer) tidak mengirim id dan
	// kolom id NOT NULL: server yang membuatnya, dan hanya kolom detail yang diterima.
	const clean = sanitizeUpdatePayload(requestedRows[0] ?? {});
	const fields = Object.fromEntries(
		Object.entries(clean).filter(([k, v]) => DETAIL_UPDATE_ALLOW.has(k) && v !== undefined)
	);
	const id = crypto.randomUUID();
	const inserted = await db
		.insert(pengaturan)
		.values({ ...fields, id, cabang_id: branch, kunci: null, nilai: null })
		.onConflictDoNothing()
		.returning({ id: pengaturan.id });
	if (inserted.length === 0) {
		throw new DomainError(409, 'Pengaturan cabang sudah ada. Muat ulang halaman lalu coba lagi.');
	}

	await publish(platform, branch, 'pengaturan', 'insert', { id });
	await auditDataChange(rawDb, branch, session, 'pengaturan', 'insert', id);
	return { ok: true, data: [{ ...fields, id }] };
}

/**
 * Memperbarui pengaturan toko dengan proteksi PIN.
 * Hanya row utama (kunci IS NULL). 0 row berubah -> 404/409, tanpa publish/audit sukses.
 */
export async function updatePengaturanRow(
	_db: Database,
	rawDb: D1Database,
	branch: string,
	session: SessionUser,
	platform: App.Platform | undefined,
	id: string,
	payload: Record<string, unknown>
) {
	if (containsProtectedDetailFields(payload)) {
		throw new DomainError(400, 'PIN/kunci/nilai hanya via endpoint khusus');
	}

	const clean = sanitizeUpdatePayload(payload as Record<string, unknown>);
	const fields = Object.entries(clean).filter(
		([k, v]) => DETAIL_UPDATE_ALLOW.has(k) && v !== undefined
	);
	if (fields.length === 0) throw new DomainError(400, 'Tidak ada field detail valid');

	const setClause = fields.map(([k]) => `${k} = ?`).join(', ');
	const values = fields.map(([, v]) =>
		typeof v === 'object' ? JSON.stringify(v) : (v as unknown)
	);

	const result = (await rawDb
		.prepare(
			`UPDATE pengaturan SET ${setClause}, updated_at = ? WHERE cabang_id = ? AND id = ? AND kunci IS NULL`
		)
		.bind(...values, new Date().toISOString(), branch, String(id))
		.run()) as unknown as { meta?: { changes?: number }; success?: boolean };

	const changes = Number(result?.meta?.changes ?? 0);
	if (!changes) throw new DomainError(404, 'Pengaturan cabang tidak ditemukan');

	await publish(platform, branch, 'pengaturan', 'update', { id });
	await auditDataChange(rawDb, branch, session, 'pengaturan', 'update', id, {
		fields: fields.map(([k]) => k)
	});
	return { ok: true };
}

// KENAPA: route HTTP hanya boleh auth + parse + respons; resolusi DB milik
// boundary server agar route tidak masuk allowlist import DB langsung.
export function getPengaturanForBranch(platform: App.Platform | undefined, branch: BranchContext) {
	return getPengaturan(getDb(platform, branch), branch);
}

export function insertPengaturanRowsForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	requestedRows: Array<Record<string, unknown>>
) {
	return insertPengaturanRows(
		getDb(platform, branch),
		getRawDb(platform, branch),
		branch,
		session,
		platform,
		requestedRows
	);
}

export function updatePengaturanRowForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: SessionUser,
	id: string,
	payload: Record<string, unknown>
) {
	return updatePengaturanRow(
		getDb(platform, branch),
		getRawDb(platform, branch),
		branch,
		session,
		platform,
		id,
		payload
	);
}
