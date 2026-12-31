import { and, eq, isNull, sql } from 'drizzle-orm';
import { pengaturan } from '$lib/database/schema';
import type { D1Database } from '@cloudflare/workers-types';
import { buildAuditPayload } from '$lib/server/auditEnvelope';
import { drainAuditOutbox } from '$lib/server/auditDrain';
import { requireBranch, type BranchContext } from '$lib/server/branchResolver';
import { getDb, getRawDb, publish, auditDataChange } from '$lib/server/dataApiHelpers';
import { sanitizeUpdatePayload } from '$lib/server/payloadFields';
import { DomainError } from '$lib/server/domainError';

export type Database = ReturnType<typeof getDb>;
export type SessionUser = App.Locals['authSession'];

const RECEIPT_LIMITS = {
	nama_toko: 50,
	alamat: 100,
	telepon: 20,
	instagram: 30,
	ucapan: 120
} as const;

function receiptFields(input: unknown, previous = false) {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new DomainError(400, 'Format identitas struk tidak valid');
	}
	const fields: Record<string, string> = {};
	for (const [key, value] of Object.entries(input)) {
		if (!Object.hasOwn(RECEIPT_LIMITS, key)) {
			throw new DomainError(403, 'Kasir hanya boleh mengubah identitas struk');
		}
		const max = RECEIPT_LIMITS[key as keyof typeof RECEIPT_LIMITS];
		if (
			typeof value !== 'string' ||
			value.length > max ||
			/\p{Cc}/u.test(key === 'ucapan' ? value.replaceAll('\n', '') : value)
		) {
			throw new DomainError(400, 'Isi identitas struk tidak valid');
		}
		fields[key] = value.trim();
	}
	if (!Object.keys(fields).length || (!previous && fields.nama_toko === '')) {
		throw new DomainError(400, 'Isi identitas struk tidak lengkap');
	}
	return fields;
}

async function writeCashierReceipt(
	db: D1Database,
	branch: string,
	session: NonNullable<SessionUser>,
	platform: App.Platform | undefined,
	payload: unknown,
	updateId?: string,
	expected?: unknown
) {
	if (session.branch !== branch || !session.userId || session.role !== 'kasir') {
		throw new DomainError(403, 'Akses identitas struk ditolak');
	}
	const target = requireBranch(branch);
	const fields = receiptFields(payload);
	const keys = Object.keys(fields);
	const original = expected === undefined ? undefined : receiptFields(expected, true);
	if (
		original &&
		(Object.keys(original).length !== keys.length ||
			keys.some((key) => !Object.hasOwn(original, key)))
	) {
		throw new DomainError(400, 'Data pembanding tidak sesuai');
	}
	if (updateId === undefined && !fields.nama_toko)
		throw new DomainError(400, 'Nama toko wajib diisi');
	const id = updateId ?? crypto.randomUUID();
	const action = updateId === undefined ? 'insert' : 'update';
	const now = new Date().toISOString();
	const values = Object.values(fields);
	const criteria = original
		? keys.map((key) => ` AND trim(coalesce(${key}, '')) = ?`).join('')
		: '';
	const mutation =
		updateId === undefined
			? db
					.prepare(
						`INSERT INTO pengaturan(id,cabang_id,kunci,nilai,${keys.join(',')},updated_at)
	VALUES(?,?,NULL,NULL,${keys.map(() => '?').join(',')},?) ON CONFLICT DO NOTHING`
					)
					.bind(id, target, ...values, now)
			: db
					.prepare(
						`UPDATE pengaturan SET ${keys.map((key) => `${key}=?`).join(',')},updated_at=?
	WHERE cabang_id=? AND id=? AND kunci IS NULL${criteria}`
					)
					.bind(...values, now, target, id, ...(original ? keys.map((key) => original[key]) : []));
	const eventId = crypto.randomUUID();
	const audit = buildAuditPayload({
		action: `pengaturan.${action}`,
		entityType: 'pengaturan',
		entityId: id,
		session: { userId: session.userId, username: session.username, role: session.role },
		metadata: { fields: keys }
	});
	// changes() refers to the immediately preceding write in the same D1 batch. Stale edits
	// and duplicate inserts create no audit event, and audit failure rolls back the edit.
	const [result] = await db.batch([
		mutation,
		db
			.prepare(
				`INSERT INTO audit_log_outbox(id,cabang_id,payload,attempt_count,last_error,created_at,updated_at)
			SELECT ?,?,?,0,NULL,?,? WHERE changes()=1`
			)
			.bind(eventId, target, audit, now, now)
	]);
	if (result.meta.changes !== 1) {
		if (updateId !== undefined && !original)
			throw new DomainError(404, 'Pengaturan cabang tidak ditemukan');
		throw new DomainError(409, 'Identitas struk berubah. Periksa kembali.');
	}
	await publish(platform, target, 'pengaturan', action, { id });
	await drainAuditOutbox(db, target, { limit: 1, ids: [eventId] });
	return { id, ...fields };
}

const DETAIL_UPDATE_ALLOW = new Set([...Object.keys(RECEIPT_LIMITS), 'halaman_terkunci']);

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
	if (session?.role === 'kasir') {
		if (requestedRows.length !== 1) throw new DomainError(400, 'Kirim satu identitas struk');
		const row = await writeCashierReceipt(rawDb, branch, session, platform, requestedRows[0]);
		return { ok: true, data: [row] };
	}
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
	payload: Record<string, unknown>,
	expected?: unknown
) {
	if (session?.role === 'kasir') {
		await writeCashierReceipt(rawDb, branch, session, platform, payload, id, expected);
		return { ok: true };
	}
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
	payload: Record<string, unknown>,
	expected?: unknown
) {
	return updatePengaturanRow(
		getDb(platform, branch),
		getRawDb(platform, branch),
		branch,
		session,
		platform,
		id,
		payload,
		expected
	);
}
