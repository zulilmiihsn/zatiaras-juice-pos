import type { D1Database, DurableObjectStorage } from '@cloudflare/workers-types';
import type { BranchContext } from '../branchResolver';
import { DomainError } from '../domainError';
import { readKioskProjectionStatus } from './kioskProjectionQueue';

export const KIOSK_ARCHIVE_JOB = 'archive:active-job';
export const OWNER_ARCHIVE_JOB = '/owner/archive-job';
type Storage = Pick<DurableObjectStorage, 'get' | 'transaction'>;

/** Never unblock on a timer alone: an in-flight D1 batch must lose its existing claim first. */
export async function clearTerminalArchiveJob(
	storage: Storage,
	db: D1Database,
	branch: BranchContext,
	id: string
) {
	const now = Date.now();
	await db
		.prepare(
			`UPDATE archive_jobs SET status='orphan', updated_at=?
		 WHERE cabang_id=? AND id=? AND status IN ('claimed','uploading') AND lease_expires_at <= ?`
		)
		.bind(new Date(now).toISOString(), branch, id, now)
		.run();
	const row = await db
		.prepare('SELECT status FROM archive_jobs WHERE cabang_id=? AND id=?')
		.bind(branch, id)
		.first<{ status: string }>();
	if (!row) throw new DomainError(503, 'Klaim arsip cabang belum dapat diperiksa.');
	if (['completed', 'restored', 'orphan', 'failed'].includes(row.status))
		await storage.transaction(async (tx) => {
			if ((await tx.get(KIOSK_ARCHIVE_JOB)) === id) await tx.delete(KIOSK_ARCHIVE_JOB);
		});
}

export async function reserveArchiveJob(
	storage: Storage,
	db: D1Database,
	branch: BranchContext,
	id: string
) {
	const prior = await storage.get<string>(KIOSK_ARCHIVE_JOB);
	if (prior && prior !== id) await clearTerminalArchiveJob(storage, db, branch, prior);
	await storage.transaction(async (tx) => {
		const status = await readKioskProjectionStatus(tx);
		const held = await tx.get<string>(KIOSK_ARCHIVE_JOB);
		if (status.shift !== 'closed' || status.paused || status.pending || (held && held !== id))
			throw new DomainError(
				409,
				'Tutup toko dan tunggu sinkronisasi serta arsip sebelumnya selesai.'
			);
		await tx.put(KIOSK_ARCHIVE_JOB, id);
	});
}
