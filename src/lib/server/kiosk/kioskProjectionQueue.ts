import type { DurableObjectStorage, DurableObjectTransaction } from '@cloudflare/workers-types';

type Storage = Pick<DurableObjectStorage, 'transaction'>;
export interface ProjectionTransaction extends Partial<
	Pick<DurableObjectStorage, 'getAlarm' | 'setAlarm'>
> {
	get<T>(key: string): Promise<T | undefined>;
	put<T>(key: string, value: T): Promise<void>;
}
type Kind =
	| 'shift-opened'
	| 'sale-recorded'
	| 'catat-recorded'
	| 'shift-closed'
	| 'stock-policy-disabled'
	| 'stock-reconciled'
	| 'purchase-recorded'
	| 'catalog-updated';
export const KIOSK_RECONCILIATION_PENDING = 'inventory:reconciliation-pending';

/** This is a coordinator snapshot, not proof that the phones have emptied their local queues. */
export async function readKioskProjectionStatus(tx: Pick<ProjectionTransaction, 'get'>) {
	const [active, policy, tail, ack] = await Promise.all([
		tx.get('shift:active'),
		tx.get('shift:open-policy'),
		tx.get<number>('projection:tail'),
		tx.get<number>('projection:ack')
	]);
	const end = tail ?? 0;
	const confirmed = ack ?? 0;
	if (
		!Number.isSafeInteger(end) ||
		!Number.isSafeInteger(confirmed) ||
		confirmed < 0 ||
		end < confirmed
	)
		throw new Error('Posisi antrean sinkronisasi tidak valid');
	return {
		shift: active === undefined ? 'uninitialized' : active === null ? 'closed' : 'open',
		paused: policy === 'rolled-back',
		pending: end - confirmed
	} as const;
}

/** Never delay a previously armed alarm when new sales arrive. */
export async function armKioskProjection(tx: ProjectionTransaction, at: number) {
	if (!tx.getAlarm || !tx.setAlarm) throw new Error('Alarm proyeksi tidak tersedia');
	const current = await tx.getAlarm();
	if (current === null || current > at) await tx.setAlarm(at);
}

export async function reserveProjectionRetry(tx: ProjectionTransaction): Promise<boolean> {
	if (
		(await tx.get('shift:active')) === undefined ||
		(await tx.get('shift:open-policy')) === 'rolled-back'
	)
		return false;
	// Reserve a durable retry before touching D1; retries must survive restarts and quota outages.
	await armKioskProjection(tx, Date.now() + 60000);
	return true;
}

export async function scheduleIdleProjection(
	tx: Pick<DurableObjectTransaction, 'get' | 'setAlarm'>
) {
	const status = await readKioskProjectionStatus(tx);
	// Keep refreshing prices off-shift, but avoid one alarm per minute when the outbox is empty.
	if (status.pending === 0) await tx.setAlarm(Date.now() + 60 * 60000);
}

/** Outbox references immutable records written in the same transaction. */
export async function enqueueKioskProjection(
	tx: ProjectionTransaction,
	kind: Kind,
	recordKey: string,
	alarmAt?: number,
	prepared?: KioskProjectionEvent['prepared']
) {
	const sequence = ((await tx.get<number>('projection:tail')) ?? 0) + 1;
	if (!Number.isSafeInteger(sequence)) throw new Error('Antrean sinkronisasi melebihi batas aman');
	await tx.put(`projection:event:${sequence}`, {
		sequence,
		kind,
		recordKey,
		...(prepared ? { prepared } : {})
	});
	await tx.put('projection:tail', sequence);
	if (alarmAt !== undefined) await armKioskProjection(tx, alarmAt);
	return sequence;
}

export interface KioskProjectionEvent {
	prepared?: { by: string; at: string };
	sequence: number;
	kind: Kind;
	record: unknown;
}

export async function peekKioskProjection(storage: Storage): Promise<KioskProjectionEvent | null> {
	return storage.transaction(async (tx) => {
		const sequence = ((await tx.get<number>('projection:ack')) ?? 0) + 1;
		if (sequence > ((await tx.get<number>('projection:tail')) ?? 0)) return null;
		const event = await tx.get<{
			sequence: number;
			kind: Kind;
			recordKey: string;
			prepared?: KioskProjectionEvent['prepared'];
		}>(`projection:event:${sequence}`);
		if (!event) throw new Error('Urutan antrean sinkronisasi tidak lengkap');
		const record = await tx.get(event.recordKey);
		if (!record) throw new Error('Data antrean sinkronisasi tidak ditemukan');
		return {
			sequence,
			kind: event.kind,
			record,
			...(event.prepared ? { prepared: event.prepared } : {})
		};
	});
}

/** Only the projector may call this, after a confirmed, idempotent central commit. */
export async function acknowledgeKioskProjectionTransaction(
	tx: DurableObjectTransaction,
	sequence: number
) {
	const ack = (await tx.get<number>('projection:ack')) ?? 0;
	if (!Number.isSafeInteger(sequence) || sequence < 1) return false;
	if (sequence <= ack) return true;
	if (sequence !== ack + 1 || !(await tx.get(`projection:event:${sequence}`))) return false;
	await tx.put('projection:ack', sequence);
	await tx.delete(`projection:event:${sequence}`);
	return true;
}

export async function acknowledgeKioskProjection(
	storage: Storage,
	sequence: number,
	prepared?: KioskProjectionEvent['prepared']
) {
	return storage.transaction(async (tx) => {
		// A barista may finish during the D1 request. Replay the same sale before advancing the cursor.
		const live = await tx.get<KioskProjectionEvent>('projection:event:' + sequence);
		if (live?.prepared && !prepared) return false;
		return acknowledgeKioskProjectionTransaction(tx, sequence);
	});
}
