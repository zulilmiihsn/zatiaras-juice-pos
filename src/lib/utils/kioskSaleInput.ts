export const KIOSK_MAX_LINES = 20;
export const KIOSK_MAX_QUANTITY = 99;
export const KIOSK_MAX_ADD_ONS = 10;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isId = (value: unknown): value is string =>
	typeof value === 'string' && value.length > 0 && value.length <= 128;
const invalid = () => new Error('Periksa data pembayaran.');

function optionalText(value: unknown, max: number) {
	if (value == null) return undefined;
	if (typeof value !== 'string' || value.length > max) throw invalid();
	return value.trim() || undefined;
}

export function parseKioskSaleLines(lines: unknown) {
	if (!Array.isArray(lines) || !lines.length || lines.length > KIOSK_MAX_LINES)
		throw new Error(`Pesanan harus berisi 1 sampai ${KIOSK_MAX_LINES} baris.`);
	return lines.map((row: unknown) => {
		if (!isObject(row)) throw invalid();
		const { productId, qty, unitPrice, portion, addOnIds } = row;
		if (
			!isId(productId) ||
			typeof qty !== 'number' ||
			!Number.isInteger(qty) ||
			qty < 1 ||
			qty > KIOSK_MAX_QUANTITY ||
			typeof unitPrice !== 'number' ||
			!Number.isSafeInteger(unitPrice) ||
			unitPrice <= 0 ||
			(portion !== 'reguler' && portion !== 'jumbo') ||
			!Array.isArray(addOnIds) ||
			addOnIds.length > KIOSK_MAX_ADD_ONS ||
			new Set(addOnIds).size !== addOnIds.length ||
			!addOnIds.every(isId)
		)
			throw invalid();
		return {
			productId,
			qty,
			unitPrice,
			portion: portion as 'reguler' | 'jumbo',
			addOnIds,
			gula: optionalText(row.gula, 20),
			es: optionalText(row.es, 20),
			catatan: optionalText(row.catatan, 200)
		};
	});
}

export function parseKioskSale(body: unknown) {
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
		cash < 0
	)
		throw invalid();

	return {
		id,
		shiftId,
		payment,
		cash,
		customerName: optionalText(body.customerName, 50),
		lines: parseKioskSaleLines(lines)
	};
}
