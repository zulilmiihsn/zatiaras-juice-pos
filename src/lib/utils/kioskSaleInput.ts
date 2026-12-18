export const KIOSK_MAX_LINES = 20;
export const KIOSK_MAX_QUANTITY = 99;
export const KIOSK_MAX_ADD_ONS = 10;
export const KIOSK_MAX_CUSTOM_NAME = 80;
export const KIOSK_MAX_CUSTOM_PRICE = 100_000_000;

export interface KioskSaleLineInput {
	productId?: string;
	customName?: string;
	qty: number;
	unitPrice: number;
	portion: 'reguler' | 'jumbo';
	addOnIds: string[];
	gula?: string;
	es?: string;
	catatan?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isId = (value: unknown): value is string =>
	typeof value === 'string' && value.length > 0 && value.length <= 128;
const hasControlChars = (value: string) => {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
};
const invalid = () => new Error('Periksa data pembayaran.');

function optionalText(value: unknown, max: number) {
	if (value == null) return undefined;
	if (typeof value !== 'string' || value.length > max) throw invalid();
	return value.trim() || undefined;
}

function parseCustomName(value: unknown): string | undefined {
	if (value == null) return undefined;
	if (typeof value !== 'string' || hasControlChars(value)) throw invalid();
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > KIOSK_MAX_CUSTOM_NAME) throw invalid();
	return trimmed;
}

export function parseKioskSaleLines(lines: unknown): KioskSaleLineInput[] {
	if (!Array.isArray(lines) || !lines.length || lines.length > KIOSK_MAX_LINES)
		throw new Error(`Pesanan harus berisi 1 sampai ${KIOSK_MAX_LINES} baris.`);
	return lines.map((row: unknown) => {
		if (!isObject(row)) throw invalid();
		const { productId, customName, qty, unitPrice, portion, addOnIds } = row;
		const parsedCustom = parseCustomName(customName);
		const hasProduct = productId != null && productId !== '';
		const hasCustom = parsedCustom !== undefined;
		if (
			hasProduct === hasCustom ||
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
		if (hasCustom) {
			if (portion !== 'reguler' || addOnIds.length > 0 || unitPrice > KIOSK_MAX_CUSTOM_PRICE)
				throw invalid();
		} else if (!isId(productId)) {
			throw invalid();
		}
		return {
			...(hasCustom ? { customName: parsedCustom } : { productId: productId as string }),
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
		payment: payment as 'tunai' | 'qris',
		cash,
		customerName: optionalText(body.customerName, 50),
		lines: parseKioskSaleLines(lines)
	};
}
