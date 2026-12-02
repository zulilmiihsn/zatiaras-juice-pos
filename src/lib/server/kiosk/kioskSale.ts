import type { Cookies } from '@sveltejs/kit';
import { decodeReceiptSnapshot } from '$lib/utils/receiptSnapshot';
import { DomainError } from '../domainError';
import { parseKioskSession, submitKioskSale } from './kioskSession';

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isId = (value: unknown): value is string =>
	typeof value === 'string' && value.length > 0 && value.length <= 128;
const invalid = () => new DomainError(400, 'Periksa data pembayaran.');

function optionalText(value: unknown, max: number) {
	if (value == null) return undefined;
	if (typeof value !== 'string' || value.length > max) throw invalid();
	return value.trim() || undefined;
}

function parseKioskSale(body: unknown) {
	if (!isObject(body) || 'branch' in body) throw invalid();
	const { id, shiftId, payment, cash, lines, qrisConfirmed } = body;
	if (
		typeof id !== 'string' ||
		!/^[-\w]{8,114}$/.test(id) ||
		typeof shiftId !== 'string' ||
		!/^[-\w]{1,128}$/.test(shiftId) ||
		(payment !== 'tunai' && payment !== 'qris') ||
		(payment === 'qris' && qrisConfirmed !== true) ||
		typeof cash !== 'number' ||
		!Number.isSafeInteger(cash) ||
		cash < 0 ||
		!Array.isArray(lines) ||
		!lines.length ||
		lines.length > 20
	)
		throw invalid();

	return {
		id,
		shiftId,
		payment,
		cash,
		customerName: optionalText(body.customerName, 50),
		lines: lines.map((row: unknown) => {
			if (!isObject(row)) throw invalid();
			const { productId, qty, unitPrice, portion, addOnIds } = row;
			if (
				!isId(productId) ||
				typeof qty !== 'number' ||
				!Number.isInteger(qty) ||
				qty < 1 ||
				qty > 99 ||
				typeof unitPrice !== 'number' ||
				!Number.isSafeInteger(unitPrice) ||
				unitPrice <= 0 ||
				(portion !== 'reguler' && portion !== 'jumbo') ||
				!Array.isArray(addOnIds) ||
				addOnIds.length > 10 ||
				!addOnIds.every(isId)
			)
				throw invalid();
			return {
				productId,
				qty,
				unitPrice,
				portion,
				addOnIds,
				gula: optionalText(row.gula, 20),
				es: optionalText(row.es, 20),
				catatan: optionalText(row.catatan, 200)
			};
		})
	};
}

export async function acceptKioskSale(
	platform: App.Platform | undefined,
	cookies: Pick<Cookies, 'get'>,
	session: NonNullable<ReturnType<typeof parseKioskSession>>,
	body: unknown,
	expectedUserId?: string
) {
	const sale = parseKioskSale(body);
	const unconfirmed = () =>
		new DomainError(
			503,
			'Status pembayaran belum terkonfirmasi. Jangan buat transaksi baru; ulangi data yang sama.'
		);
	let result: Awaited<ReturnType<typeof submitKioskSale>>;
	try {
		result = await submitKioskSale(platform, cookies, session, { ...sale, expectedUserId });
	} catch {
		// The sale may have committed before the response was lost.
		throw unconfirmed();
	}
	if (!result || result.ok === false) throw new DomainError(401, 'Sesi kasir telah berakhir.');
	if (result.status === 'rejected')
		throw new DomainError(
			409,
			typeof result.message === 'string' ? result.message : 'Penjualan ditolak.'
		);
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
