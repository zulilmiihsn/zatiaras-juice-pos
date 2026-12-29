import type { DurableObjectStorage, DurableObjectTransaction } from '@cloudflare/workers-types';
import { parseKioskSale } from '$lib/utils/kioskSaleInput';
import type { BranchContext } from '../branchResolver';
import type { CoordinatedSaleRecord } from '../checkout/coordinatedSale';
import { CheckoutDomainError } from '../checkout/utils';

export const OWNER_SALE_REPLACEMENT = '/owner/sale-replace';
type Journal = Pick<DurableObjectStorage, 'get'>;
type Sale = ReturnType<typeof parseKioskSale>;
type Rejection = {
	branch: BranchContext;
	cashierId: string;
	sale: Sale;
	total: number;
	message: string;
	rejectedAt: string;
	prepared: boolean;
};
export type Replacement = {
	branch: BranchContext;
	cashierId: string;
	actorId: string;
	sale: Sale;
	corrected: Sale;
	reason: string;
};
type Resolution = Omit<Replacement, 'sale'> & { replacedAt: string; total: number };

const rejectedKey = (id: string) => 'sale:offline-rejected:' + id;
const resolvedKey = (id: string) => 'sale:replaced:' + id;
const conflict = () =>
	new CheckoutDomainError(409, 'ID penjualan sudah dipakai atau data koreksi berbeda.');
const equal = (a: Sale, b: Sale) => JSON.stringify(a) === JSON.stringify(b);
const amount = (sale: Sale) => sale.lines.reduce((sum, line) => sum + line.qty * line.unitPrice, 0);

export function parseReplacement(branch: BranchContext, raw: unknown): Replacement {
	const { actorId, cashierId, sale, corrected, reason } = (raw ?? {}) as Partial<Replacement>;
	if (
		!actorId ||
		typeof actorId !== 'string' ||
		actorId.length > 128 ||
		!cashierId ||
		typeof cashierId !== 'string' ||
		cashierId.length > 128 ||
		typeof reason !== 'string' ||
		!reason.trim() ||
		reason.length > 300 ||
		/[\p{Cc}]/u.test(reason)
	)
		throw new CheckoutDomainError(400, 'Periksa identitas dan alasan koreksi.');
	try {
		const original = parseKioskSale(sale);
		const next = parseKioskSale(corrected);
		if (
			original.id !== next.id &&
			original.shiftId === next.shiftId &&
			Number.isSafeInteger(amount(original)) &&
			Number.isSafeInteger(amount(next))
		)
			return { branch, actorId, cashierId, sale: original, corrected: next, reason: reason.trim() };
	} catch {
		// Invalid drafts never reach the journal.
	}
	throw new CheckoutDomainError(
		400,
		'Periksa transaksi asal dan pengganti. Gunakan ID baru pada shift yang sama.'
	);
}

// The authenticated device route has already checked QRIS confirmation and removed that flag.
function deviceSale(body: Record<string, unknown>) {
	const { id, shiftId, payment, cash, customerName, lines } = body;
	return parseKioskSale({
		id,
		shiftId,
		payment,
		cash,
		customerName,
		lines,
		qrisConfirmed: payment === 'qris'
	});
}

export async function rememberRejectedSale(
	storage: Pick<DurableObjectStorage, 'transaction'>,
	branch: BranchContext,
	cashierId: string,
	body: Record<string, unknown>,
	message: string
) {
	if (body.expectedUserId !== cashierId || (body.offlineLedger !== true && body.prepared !== true))
		return;
	let sale: Sale;
	try {
		sale = deviceSale(body);
	} catch {
		return;
	}
	const total = amount(sale);
	if (!Number.isSafeInteger(total)) return;
	await storage.transaction(async (tx) => {
		if ((await tx.get('sale:request:' + sale.id)) || (await tx.get(rejectedKey(sale.id)))) return;
		await tx.put(rejectedKey(sale.id), {
			branch,
			cashierId,
			sale,
			total,
			message,
			prepared: body.prepared === true,
			rejectedAt: new Date().toISOString()
		} satisfies Rejection);
	});
}

async function requireRejection(
	storage: Journal,
	branch: BranchContext,
	cashierId: string,
	sale: Sale
) {
	const rejected = await storage.get<Rejection>(rejectedKey(sale.id));
	if (!rejected)
		throw new CheckoutDomainError(
			409,
			'Bukti penolakan belum ada. Kasir perlu memeriksa status lalu mengirim ulang transaksi asal jika belum tercatat.'
		);
	if (rejected.branch !== branch || rejected.cashierId !== cashierId || !equal(rejected.sale, sale))
		throw conflict();
	return rejected;
}

// Called inside the same transaction as inventory reservation, totals, receipt and projection.
// The immutable rejection holds the original lines. The resolution holds the corrected lines.
export async function reserveSaleResolution(
	tx: DurableObjectTransaction,
	branch: BranchContext,
	cashierId: string,
	id: string,
	shiftId: string,
	now: number,
	device?: { body: Record<string, unknown>; replacement?: Replacement }
) {
	if (await tx.get(resolvedKey(id))) throw conflict();
	const replacement = device?.replacement;
	if (!replacement) {
		// A retry of a rejected offline ID may only book the exact original payload.
		const prior = await tx.get<Rejection>(rejectedKey(id));
		if (prior) {
			try {
				if (
					device &&
					prior.branch === branch &&
					prior.cashierId === cashierId &&
					equal(prior.sale, deviceSale(device.body))
				)
					return;
			} catch {
				// Legacy or malformed requests cannot claim an offline ID.
			}
			throw conflict();
		}
		return;
	}
	const { sale, ...resolution } = replacement;
	if (
		branch !== resolution.branch ||
		cashierId !== resolution.cashierId ||
		resolution.corrected.id !== id ||
		resolution.corrected.shiftId !== shiftId ||
		sale.id === id ||
		sale.shiftId !== shiftId ||
		(await tx.get('sale:request:' + sale.id)) ||
		(await tx.get(resolvedKey(sale.id))) ||
		(await tx.get(rejectedKey(id)))
	)
		throw conflict();
	const original = await requireRejection(tx, branch, cashierId, sale);
	await tx.put(resolvedKey(sale.id), {
		...resolution,
		total: amount(resolution.corrected),
		replacedAt: new Date(now).toISOString()
	} satisfies Resolution);
	return original.prepared === true;
}

export async function lookupSaleResolution(
	storage: Journal,
	branch: BranchContext,
	cashierId: string,
	body: Record<string, unknown>,
	retry?: Replacement
) {
	if (typeof body.id !== 'string') return null;
	const saved = await storage.get<Resolution>(resolvedKey(body.id));
	if (!saved && !retry) return null;
	let sale: Sale;
	try {
		sale = deviceSale(body);
	} catch {
		throw conflict();
	}
	if (await storage.get('sale:request:' + sale.id)) throw conflict();
	await requireRejection(storage, branch, cashierId, sale);
	if (!saved) return null;
	if (
		saved.branch !== branch ||
		saved.cashierId !== cashierId ||
		(retry &&
			(saved.actorId !== retry.actorId ||
				saved.reason !== retry.reason ||
				!equal(saved.corrected, retry.corrected)))
	)
		throw conflict();
	const record = await storage.get<CoordinatedSaleRecord>('sale:request:' + saved.corrected.id);
	if (
		!record ||
		record.userId !== cashierId ||
		record.request.shiftId !== sale.shiftId ||
		record.receipt.total_amount !== saved.total
	)
		throw new CheckoutDomainError(503, 'Bukti transaksi pengganti belum terkonfirmasi.');
	const { corrected, reason, actorId, replacedAt } = saved;
	return {
		status: 'replaced' as const,
		branch,
		cashierId,
		originalSaleId: sale.id,
		receiptId: corrected.id,
		corrected: { ...corrected, ...(corrected.payment === 'qris' ? { qrisConfirmed: true } : {}) },
		reason,
		actorId,
		replacedAt,
		receipt: record.receipt,
		orderNumber: record.orderNumber
	};
}
