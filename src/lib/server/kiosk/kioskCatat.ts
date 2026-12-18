import type { D1Database, DurableObjectStorage } from '@cloudflare/workers-types';
import type { BranchContext } from '../branchResolver';
import {
	CATAT_CLOSED,
	CATAT_CONFLICT,
	hasCommittedCatat,
	prepareCatat,
	type CatatActor,
	type CatatCommand
} from '../catatLedger';
import { DomainError } from '../domainError';
import { addCoordinatedCashMovement, type OpenShift } from './coordinatedShift';
import { enqueueKioskProjection } from './kioskProjectionQueue';
import { requestKioskOwner } from './kioskOwnerClient';

export const KIOSK_CATAT = '/ledger/catat';
const unconfirmed = 'Catatan belum terkonfirmasi. Ulangi catatan yang sama.';

type Storage = Pick<DurableObjectStorage, 'get' | 'transaction'>;
interface Receipt {
	ok: true;
	duplicate: boolean;
	pending_sync: boolean;
}

export async function submitKioskCatat(
	platform: App.Platform | undefined,
	branch: BranchContext,
	command: CatatCommand
) {
	const result = await requestKioskOwner<Receipt>(
		platform,
		branch,
		KIOSK_CATAT,
		{ actor: command.actor, entry: command.entry },
		unconfirmed
	);
	if (
		result?.ok !== true ||
		typeof result.duplicate !== 'boolean' ||
		typeof result.pending_sync !== 'boolean'
	)
		throw new DomainError(503, unconfirmed);
	return result;
}

/** The close and Catat contend on the same active shift inside the same journal. */
export async function recordKioskCatat(
	storage: Storage,
	db: D1Database,
	branch: BranchContext,
	command: CatatCommand,
	alarmAt?: number
) {
	const { entry, fingerprint } = command;
	if (entry.cabang_id !== branch) throw new DomainError(409, CATAT_CONFLICT);
	const key = 'shift:catat:' + entry.id;
	type CatatRecord = CatatCommand & { sequence: number };
	const replay = (prior: CatatRecord) => {
		if (prior.fingerprint !== fingerprint) throw new DomainError(409, CATAT_CONFLICT);
		return { duplicate: true, sequence: prior.sequence };
	};
	const previous = await storage.get<CatatRecord>(key);
	if (previous) return replay(previous);
	if (await hasCommittedCatat(db, branch, command)) return { duplicate: true, sequence: 0 };
	return storage.transaction(async (tx) => {
		const prior = await tx.get<CatatRecord>(key);
		if (prior) return replay(prior);
		const shift = await tx.get<OpenShift | null>('shift:active');
		const policy = await tx.get('shift:open-policy');
		if (shift === undefined || (policy !== 'unlocked' && policy !== 'pin'))
			throw new DomainError(503, 'Koordinator shift belum siap.');
		if (!shift || shift.id !== entry.id_sesi_toko) throw new DomainError(409, CATAT_CLOSED);
		if (
			entry.metode_bayar === 'tunai' &&
			!(await addCoordinatedCashMovement(tx, shift, entry.tipe, entry.nominal))
		)
			throw new DomainError(409, 'Nominal melampaui batas aman kas shift.');
		const sequence = await enqueueKioskProjection(tx, 'catat-recorded', key, alarmAt);
		await tx.put(key, { ...command, sequence });
		return { duplicate: false, sequence };
	});
}

export async function handleKioskCatat(
	storage: Storage,
	db: D1Database,
	branch: BranchContext,
	input: { actor: CatatActor; entry: unknown } | undefined,
	alarmAt: number | undefined,
	drain: () => Promise<void>
) {
	try {
		if (!input) throw new DomainError(400, 'Data Catat tidak tersedia.');
		const command = prepareCatat(branch, input.actor, input.entry);
		const { duplicate, sequence } = await recordKioskCatat(storage, db, branch, command, alarmAt);
		let confirmed = (await storage.get<number>('projection:ack')) ?? 0;
		if (sequence > confirmed) {
			try {
				await drain();
				confirmed = (await storage.get<number>('projection:ack')) ?? 0;
			} catch {
				// The journal and retry alarm are durable; this is not a rejected movement.
			}
		}
		return Response.json(
			{ ok: true, duplicate, pending_sync: sequence > confirmed } satisfies Receipt,
			{ headers: { 'Cache-Control': 'no-store' } }
		);
	} catch (error) {
		if (error instanceof DomainError)
			return Response.json({ message: error.message }, { status: error.status });
		return Response.json({ message: unconfirmed }, { status: 503 });
	}
}
