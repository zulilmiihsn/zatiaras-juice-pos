import {
	enqueueKioskProjection,
	KIOSK_RECONCILIATION_PENDING,
	type ProjectionTransaction
} from './kioskProjectionQueue';
import { KIOSK_ARCHIVE_JOB } from './kioskArchiveGuard';
import { normalizeMoney } from '$lib/utils/money';

export interface OpenShift {
	id: string;
	userId: string;
	openingCash: number;
	openedAt: number;
}

type ShiftTransaction = ProjectionTransaction;

interface SaleTotals {
	cashSales: number;
	nonCashSales: number;
	saleCount: number;
	manualCashIn?: number;
	manualCashOut?: number;
}

async function readSaleTotals(tx: Pick<ShiftTransaction, 'get'>, id: string): Promise<SaleTotals> {
	return (
		(await tx.get<SaleTotals>('shift:totals:' + id)) ?? {
			cashSales: 0,
			nonCashSales: 0,
			saleCount: 0
		}
	);
}

function expectedDrawerCash(shift: OpenShift, totals: SaleTotals) {
	const income = shift.openingCash + totals.cashSales + (totals.manualCashIn ?? 0);
	const expense = totals.manualCashOut ?? 0;
	return Number.isSafeInteger(income) && Number.isSafeInteger(expense) ? income - expense : NaN;
}

async function summarizeSales(tx: Pick<ShiftTransaction, 'get'>, shift: OpenShift) {
	const totals = await readSaleTotals(tx, shift.id);
	return { ...totals, expectedCash: expectedDrawerCash(shift, totals) };
}

/** Separate from sales: Catat changes the physical drawer, never turnover or order counts. */
export async function addCoordinatedCashMovement(
	tx: ShiftTransaction,
	shift: OpenShift,
	direction: 'in' | 'out',
	amount: number
) {
	if (!Number.isSafeInteger(amount) || amount < 0) return false;
	const totals = await readSaleTotals(tx, shift.id);
	const field = direction === 'in' ? 'manualCashIn' : 'manualCashOut';
	const updated = { ...totals, [field]: (totals[field] ?? 0) + amount };
	if (!Number.isSafeInteger(expectedDrawerCash(shift, updated))) return false;
	await tx.put('shift:totals:' + shift.id, updated);
	return true;
}

/** Called in the same storage transaction as the idempotent sale write. */
export async function addCoordinatedSaleTotals(
	tx: ShiftTransaction,
	shift: OpenShift,
	amount: number,
	method: 'tunai' | 'non-tunai'
) {
	const totals = await readSaleTotals(tx, shift.id);
	totals.saleCount++;
	if (method === 'tunai') totals.cashSales += amount;
	else totals.nonCashSales += amount;
	if (
		![
			totals.saleCount,
			totals.cashSales + totals.nonCashSales,
			expectedDrawerCash(shift, totals)
		].every(Number.isSafeInteger)
	)
		return false;
	await tx.put('shift:totals:' + shift.id, totals);
	return true;
}

export async function readCoordinatedShift(tx: Pick<ShiftTransaction, 'get'>) {
	const active = await tx.get<OpenShift | null>('shift:active');
	if (active === undefined) return { state: 'uninitialized' } as const;
	if (active)
		return {
			state: 'open',
			id: active.id,
			openingCash: active.openingCash,
			salesSummary: await summarizeSales(tx, active)
		} as const;
	const policy = await tx.get('shift:open-policy');
	return policy === 'unlocked' || policy === 'pin'
		? ({ state: 'closed' } as const)
		: ({ state: 'policy-blocked' } as const);
}

/** Run inside the branch object's storage.transaction. Only a reconciled branch may open. */
export async function openCoordinatedShift(
	tx: ShiftTransaction,
	input: OpenShift,
	alarmAt?: number
) {
	if (
		!/^[a-zA-Z0-9_-]{1,128}$/.test(input.id) ||
		!input.userId ||
		!Number.isSafeInteger(input.openingCash) ||
		input.openingCash < 0 ||
		!Number.isSafeInteger(input.openedAt) ||
		input.openedAt <= 0
	) {
		throw new Error('Data buka toko tidak valid');
	}
	const key = `shift:request:${input.id}`;
	const prior = await tx.get<{ userId: string; shift: OpenShift }>(key);
	if (prior) {
		if (prior.userId !== input.userId || prior.shift.openingCash !== input.openingCash)
			return { status: 'conflict' } as const;
		return { status: 'replayed', shift: prior.shift } as const;
	}
	const active = await tx.get<OpenShift | null>('shift:active');
	if (active === undefined) return { status: 'uninitialized' } as const;
	if (active && active.openingCash !== input.openingCash) return { status: 'conflict' } as const;
	if (!active && (await tx.get(KIOSK_ARCHIVE_JOB))) return { status: 'archiving' } as const;
	if (!active && (await tx.get(KIOSK_RECONCILIATION_PENDING)))
		return { status: 'reconciling' } as const;
	const shift = active ?? { ...input, openingCash: normalizeMoney(input.openingCash) };
	if (!active) {
		await tx.put('shift:active', shift);
		await enqueueKioskProjection(tx, 'shift-opened', key, alarmAt);
	}
	// Keep even the second HP's receipt: a delayed retry after close must not reopen the shop.
	await tx.put(key, { userId: input.userId, shift });
	return { status: active ? 'already-open' : 'opened', shift } as const;
}

export interface ClosedShift extends OpenShift {
	closedAt: number;
	closedBy: string;
	salesSummary: Awaited<ReturnType<typeof summarizeSales>>;
}

/** Record the original close before clearing the active pointer in the same transaction. */
export async function closeCoordinatedShift(
	tx: ShiftTransaction,
	id: string,
	userId: string,
	now: number,
	alarmAt?: number
) {
	const key = 'shift:closed:' + id;
	const prior = await tx.get<ClosedShift>(key);
	if (prior) return { status: 'replayed', shift: prior } as const;
	const active = await tx.get<OpenShift | null>('shift:active');
	if (!active || active.id !== id) return { status: 'conflict' } as const;
	const shift = {
		...active,
		closedAt: Math.max(active.openedAt, now),
		closedBy: userId,
		salesSummary: await summarizeSales(tx, active)
	};
	await tx.put(key, shift);
	await tx.put('shift:active', null);
	await enqueueKioskProjection(tx, 'shift-closed', key, alarmAt);
	return { status: 'closed', shift } as const;
}
