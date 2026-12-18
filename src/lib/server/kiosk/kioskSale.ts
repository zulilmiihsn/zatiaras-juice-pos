import type { Cookies } from '@sveltejs/kit';
import { decodeReceiptSnapshot } from '$lib/utils/receiptSnapshot';
import { parseKioskSale } from '$lib/utils/kioskSaleInput';
import { DomainError } from '../domainError';
import { parseKioskSession, submitKioskSale } from './kioskSession';

export async function acceptKioskSale(
	platform: App.Platform | undefined,
	cookies: Pick<Cookies, 'get'>,
	session: NonNullable<ReturnType<typeof parseKioskSession>>,
	body: unknown,
	expectedUserId: string,
	prepared = false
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
			prepared
		});
	} catch {
		// The sale may have committed before the response was lost.
		throw unconfirmed();
	}
	if (!result || result.ok === false) throw new DomainError(401, 'Sesi kasir telah berakhir.');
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
