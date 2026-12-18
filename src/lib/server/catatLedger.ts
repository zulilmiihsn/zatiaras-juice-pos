import { createHash } from 'node:crypto';
import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from './branchResolver';
import { appendAuditLog } from './auditLog';
import { publish } from './dataApiHelpers';
import { DomainError } from './domainError';
import { validateManualLedgerRows } from './ledgerValidation';
import type { AuthSession } from './sessionStore';

export type CatatActor = Pick<AuthSession, 'userId' | 'username' | 'role'>;
export const CATAT_FINGERPRINT = 'catat:v1:';
export const CATAT_CONFLICT =
	'ID catatan sudah dipakai untuk isi atau akun berbeda. Periksa riwayat.';
export const CATAT_CLOSED = 'Shift catatan sudah berubah. Periksa catatan bersama pemilik.';

function optionalText(value: unknown) {
	if (value == null) return null;
	if (typeof value !== 'string' || value.length > 256)
		throw new DomainError(400, 'Referensi catatan tidak valid.');
	return value;
}

/** Only business fields participate: transport metadata changes on every retry. */
export function prepareCatat(branch: BranchContext, actor: CatatActor, input: unknown) {
	const [row] = validateManualLedgerRows([input]);
	if (
		!actor ||
		!['kasir', 'pemilik'].includes(actor.role) ||
		typeof actor.userId !== 'string' ||
		!actor.userId.trim() ||
		actor.userId.length > 128 ||
		typeof actor.username !== 'string' ||
		actor.username.length > 256 ||
		(row.cabang_id !== undefined && row.cabang_id !== branch) ||
		row.sumber !== 'catat' ||
		typeof row.id !== 'string' ||
		!row.id.trim() ||
		row.id.length > 128 ||
		typeof row.id_sesi_toko !== 'string' ||
		!row.id_sesi_toko.trim() ||
		row.id_sesi_toko.length > 128 ||
		typeof row.waktu !== 'string' ||
		typeof row.deskripsi !== 'string' ||
		row.deskripsi.length > 1000 ||
		typeof row.nominal !== 'number' ||
		(row.tipe !== 'in' && row.tipe !== 'out') ||
		typeof row.jenis !== 'string' ||
		typeof row.metode_bayar !== 'string'
	)
		throw new DomainError(400, 'Catatan shift tidak valid.');
	const entry = {
		id: row.id,
		cabang_id: branch,
		id_sesi_toko: row.id_sesi_toko,
		sumber: 'catat',
		waktu: new Date(row.waktu).toISOString(),
		tipe: row.tipe,
		jenis: row.jenis,
		nominal: row.nominal,
		deskripsi: row.deskripsi,
		metode_bayar: row.metode_bayar,
		nama_pelanggan: optionalText(row.nama_pelanggan),
		transaction_id: optionalText(row.transaction_id)
	} as const;
	const hash = createHash('sha256')
		.update(JSON.stringify([actor.userId, entry]))
		.digest('hex');
	return {
		entry,
		actor: { userId: actor.userId, username: actor.username, role: actor.role },
		fingerprint: CATAT_FINGERPRINT + hash
	};
}

export type CatatCommand = ReturnType<typeof prepareCatat>;

export async function hasCommittedCatat(
	db: D1Database,
	branch: BranchContext,
	command: CatatCommand
) {
	// IDs are globally unique, but only same-branch data may be read for comparison.
	const saved = await db
		.prepare(
			`SELECT b.id, b.cabang_id, b.id_sesi_toko, b.sumber, b.waktu, b.tipe, b.jenis, b.nominal,
				b.deskripsi, b.metode_bayar, b.nama_pelanggan, b.transaction_id, b.request_fingerprint
			FROM (SELECT id FROM buku_kas WHERE id = ?) AS occupied
			LEFT JOIN buku_kas b ON b.id = occupied.id AND b.cabang_id = ?`
		)
		.bind(command.entry.id, branch)
		.first<Record<string, unknown>>();
	if (!saved) return false;
	if (saved.cabang_id !== branch) throw new DomainError(409, CATAT_CONFLICT);
	// Pre-journal clients left no fingerprint. Only an exact legacy record is a replay.
	let previous = saved.request_fingerprint;
	if (
		previous == null &&
		saved.sumber === 'catat' &&
		saved.id_sesi_toko === command.entry.id_sesi_toko
	) {
		try {
			previous = prepareCatat(branch, command.actor, saved).fingerprint;
		} catch (cause) {
			if (!(cause instanceof DomainError)) throw cause;
		}
	}
	if (previous !== command.fingerprint) throw new DomainError(409, CATAT_CONFLICT);
	return true;
}

/** D1 owns a direct shift; a managed shift accepts writes only via the ordered projector. */
export async function commitShiftCatat(
	db: D1Database,
	platform: App.Platform | undefined,
	branch: BranchContext,
	command: CatatCommand,
	managed: boolean
) {
	const { entry, fingerprint, actor } = command;
	if (entry.cabang_id !== branch || prepareCatat(branch, actor, entry).fingerprint !== fingerprint)
		throw new DomainError(409, CATAT_CONFLICT);
	const saved = await db
		.prepare(
			`INSERT INTO buku_kas
			(id,cabang_id,waktu,sumber,tipe,jenis,nominal,deskripsi,metode_bayar,id_sesi_toko,
			 nama_pelanggan,transaction_id,request_fingerprint)
			SELECT ?,?,?,'catat',?,?,?,?,?,?,?,?,?
			WHERE EXISTS (SELECT 1 FROM sesi_toko
				WHERE cabang_id = ? AND id = ? AND is_active = 1 AND kiosk_managed = ?)
			ON CONFLICT(id) DO NOTHING RETURNING id`
		)
		.bind(
			entry.id,
			branch,
			entry.waktu,
			entry.tipe,
			entry.jenis,
			entry.nominal,
			entry.deskripsi,
			entry.metode_bayar,
			entry.id_sesi_toko,
			entry.nama_pelanggan,
			entry.transaction_id,
			fingerprint,
			branch,
			entry.id_sesi_toko,
			managed ? 1 : 0
		)
		.first();
	if (!saved) {
		if (await hasCommittedCatat(db, branch, command)) return { ok: true, duplicate: true };
		throw new DomainError(409, CATAT_CLOSED);
	}
	await appendAuditLog(db, branch, {
		session: actor,
		action: 'buku_kas.insert',
		entityType: 'buku_kas',
		entityId: entry.id,
		metadata: { count: 1, transaction_id: entry.transaction_id }
	});
	await publish(platform, branch, 'buku_kas', 'insert', { id: entry.id });
	return { ok: true, duplicate: false };
}
