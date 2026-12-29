import type { Cookies } from '@sveltejs/kit';
import { decodeReceiptSnapshot } from '$lib/utils/receiptSnapshot';
import { parseKioskSale } from '$lib/utils/kioskSaleInput';
import { DomainError } from '../domainError';
import type { BranchContext } from '../branchResolver';
import { requestKioskOwner } from './kioskOwnerClient';
import {
	OWNER_SALE_REPLACEMENT,
	parseReplacement,
	type lookupSaleResolution
} from './kioskSaleResolution';
import { parseKioskSession, readKioskReview, submitKioskSale } from './kioskSession';

type Proof = NonNullable<Awaited<ReturnType<typeof lookupSaleResolution>>>;

function readProof(
	result: Partial<Proof> | null,
	branch: string,
	cashierId: string,
	sale: ReturnType<typeof parseKioskSale>
) {
	const unavailable = () => new DomainError(503, 'Bukti koreksi belum terkonfirmasi.');
	if (
		!result ||
		result.status !== 'replaced' ||
		result.branch !== branch ||
		result.cashierId !== cashierId ||
		result.originalSaleId !== sale.id ||
		result.receiptId === sale.id ||
		typeof result.actorId !== 'string' ||
		!result.actorId ||
		typeof result.reason !== 'string' ||
		!result.reason ||
		typeof result.replacedAt !== 'string' ||
		!Number.isFinite(Date.parse(result.replacedAt)) ||
		typeof result.orderNumber !== 'number' ||
		!Number.isSafeInteger(result.orderNumber) ||
		result.orderNumber < 1
	)
		throw unavailable();
	let corrected: ReturnType<typeof parseKioskSale>;
	try {
		corrected = parseKioskSale(result.corrected);
	} catch {
		throw unavailable();
	}
	const receipt = decodeReceiptSnapshot(result.receipt);
	if (
		!receipt ||
		corrected.id !== result.receiptId ||
		corrected.shiftId !== sale.shiftId ||
		receipt.total_amount !==
			corrected.lines.reduce((total, line) => total + line.unitPrice * line.qty, 0)
	)
		throw unavailable();
	return {
		status: result.status,
		originalSaleId: sale.id,
		receiptId: corrected.id,
		receipt,
		corrected: { ...corrected, ...(corrected.payment === 'qris' ? { qrisConfirmed: true } : {}) },
		branch,
		cashierId,
		orderNumber: result.orderNumber,
		actorId: result.actorId,
		reason: result.reason,
		replacedAt: result.replacedAt
	};
}

export async function replaceKioskSale(
	platform: App.Platform | undefined,
	branch: BranchContext,
	actorId: string,
	cashierId: string,
	body: unknown
) {
	const { sale, corrected, reason } = (body ?? {}) as Record<string, unknown>;
	const input = { actorId, cashierId, sale, corrected, reason };
	const command = parseReplacement(branch, input);
	const unavailable = 'Koreksi belum terkonfirmasi. Ulangi permintaan yang sama.';
	const result = await requestKioskOwner<Proof>(
		platform,
		branch,
		OWNER_SALE_REPLACEMENT,
		input,
		unavailable
	);
	const proof = readProof(result, branch, cashierId, command.sale);
	if (
		proof.actorId !== actorId ||
		proof.reason !== command.reason ||
		JSON.stringify(parseKioskSale(proof.corrected)) !== JSON.stringify(command.corrected)
	)
		throw new DomainError(503, unavailable);
	return proof;
}

/** Never writes: a missing or unreadable reply is reported as unconfirmed. */
export async function lookupKioskEntry(
	platform: App.Platform | undefined,
	cookies: Pick<Cookies, 'get'>,
	session: NonNullable<ReturnType<typeof parseKioskSession>>,
	lookup: unknown,
	expectedUserId: string
) {
	const { sale, entry } = (lookup ?? {}) as { sale?: unknown; entry?: unknown };
	if ((sale === undefined) === (entry === undefined))
		throw new DomainError(400, 'Data tinjauan tidak valid.');
	let fields: Record<string, unknown> = { entry };
	if (sale !== undefined) {
		try {
			fields = parseKioskSale(sale);
		} catch (error) {
			throw new DomainError(400, error instanceof Error ? error.message : 'Periksa data.');
		}
	}
	const unconfirmed = () => new DomainError(503, 'Status di pusat belum dapat diperiksa.');
	const result = await readKioskReview(platform, cookies, session, {
		...fields,
		expectedUserId
	}).catch(() => {
		throw unconfirmed();
	});
	if (!result || result.ok === false) throw new DomainError(401, 'Sesi kasir telah berakhir.');
	const { status } = result;
	if (status === 'replaced' && sale !== undefined)
		return readProof(
			result,
			session.branch,
			expectedUserId,
			fields as ReturnType<typeof parseKioskSale>
		);
	if (status === 'conflict') return { status };
	if (status === 'absent') return { status, shiftActive: result.shiftActive === true };
	if (status !== 'recorded') throw unconfirmed();
	if (entry !== undefined) {
		const { entryId, pendingSync } = result;
		if (
			typeof entryId !== 'string' ||
			!entryId ||
			entryId !== (entry as { id?: unknown } | null)?.id ||
			typeof pendingSync !== 'boolean'
		)
			throw unconfirmed();
		return { status, entryId, pendingSync };
	}
	const receipt = decodeReceiptSnapshot(result.receipt);
	if (!receipt) throw unconfirmed();
	return { status, receipt, receiptId: fields.id, orderNumber: result.orderNumber };
}

export async function acceptKioskSale(
	platform: App.Platform | undefined,
	cookies: Pick<Cookies, 'get'>,
	session: NonNullable<ReturnType<typeof parseKioskSession>>,
	body: unknown,
	expectedUserId: string,
	prepared = false,
	offlineLedger = false
) {
	let sale: ReturnType<typeof parseKioskSale>;
	try {
		sale = parseKioskSale(body);
	} catch (error) {
		throw new DomainError(400, error instanceof Error ? error.message : 'Periksa data pembayaran.');
	}
	const unconfirmed = () =>
		new DomainError(
			503,
			'Status pembayaran belum terkonfirmasi. Jangan buat transaksi baru; ulangi data yang sama.'
		);
	let result: Awaited<ReturnType<typeof submitKioskSale>>;
	try {
		result = await submitKioskSale(platform, cookies, session, {
			...sale,
			expectedUserId,
			offlineLedger,
			prepared
		});
	} catch {
		// The sale may have committed before the response was lost.
		throw unconfirmed();
	}
	if (!result || result.ok === false) throw new DomainError(401, 'Sesi kasir telah berakhir.');
	if (result.status === 'replaced') return readProof(result, session.branch, expectedUserId, sale);
	if (result.status === 'rejected')
		return {
			rejectedSaleId: sale.id,
			message: typeof result.message === 'string' ? result.message : 'Penjualan ditolak.'
		} as const;
	if (result.status === 'recorded' || result.status === 'replayed') {
		const receipt = decodeReceiptSnapshot(result.receipt);
		const { orderNumber } = result;
		if (
			receipt &&
			typeof orderNumber === 'number' &&
			Number.isSafeInteger(orderNumber) &&
			orderNumber > 0
		)
			return { receipt, receiptId: sale.id, orderNumber };
	}
	throw unconfirmed();
}
