import type { KioskShiftControl } from '$lib/types/store';

export const shiftIdPattern = /^[\w-]{1,128}$/;

export const isNonNegativeInteger = (value: unknown): value is number =>
	typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function decodeKioskShift(value: unknown): KioskShiftControl['shift'] | null {
	if (!value || typeof value !== 'object' || !('state' in value)) return null;
	const { state } = value;
	if (state === 'closed' || state === 'uninitialized' || state === 'policy-blocked')
		return { state };
	if (
		state !== 'open' ||
		!('id' in value) ||
		typeof value.id !== 'string' ||
		!shiftIdPattern.test(value.id)
	)
		return null;
	if (!('openingCash' in value) || !isNonNegativeInteger(value.openingCash)) return null;
	if (!('salesSummary' in value) || !value.salesSummary || typeof value.salesSummary !== 'object')
		return null;
	const { cashSales, nonCashSales, expectedCash, saleCount } = value.salesSummary as Record<
		string,
		unknown
	>;
	if (
		!isNonNegativeInteger(cashSales) ||
		!isNonNegativeInteger(nonCashSales) ||
		!isNonNegativeInteger(expectedCash) ||
		!isNonNegativeInteger(saleCount) ||
		!Number.isSafeInteger(cashSales + nonCashSales) ||
		expectedCash !== value.openingCash + cashSales
	)
		return null;
	return {
		state,
		id: value.id,
		openingCash: value.openingCash,
		salesSummary: { cashSales, nonCashSales, expectedCash, saleCount }
	};
}
