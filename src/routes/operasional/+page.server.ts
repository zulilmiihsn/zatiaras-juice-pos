import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { parseKioskSession, readKioskSession } from '$lib/server/kiosk/kioskSession';
import { changeCashierShift } from '$lib/server/kiosk/cashierShift';
import { acceptKioskSale } from '$lib/server/kiosk/kioskSale';
import { DomainError } from '$lib/server/domainError';
import { SESSION_COOKIE } from '$lib/server/sessionStore';

const legacyShiftAction =
	(action: 'open' | 'close') =>
	async ({ request, cookies, platform }: RequestEvent) => {
		const scope = parseKioskSession(cookies.get(SESSION_COOKIE));
		if (!scope) redirect(303, '/login');
		const form = await request.formData();
		const rawCash = form.get('openingCash');
		try {
			return await changeCashierShift(
				platform,
				cookies,
				scope,
				{
					action,
					id: form.get('id'),
					openingCash:
						typeof rawCash === 'string' && /^\d+$/.test(rawCash) ? Number(rawCash) : null,
					confirm: form.get('confirm') === 'yes',
					pin: form.get('pin'),
					expectedBranch: form.get('expectedBranch'),
					expectedUserId: form.get('expectedUserId')
				},
				true
			);
		} catch (cause) {
			if (!(cause instanceof DomainError)) throw cause;
			return fail(cause.status, { message: cause.message });
		}
	};

export const load: PageServerLoad = async ({ request, cookies, platform, setHeaders }) => {
	setHeaders({ 'Cache-Control': 'private, no-store' });
	const scope = parseKioskSession(cookies.get(SESSION_COOKIE));
	if (!scope) redirect(303, '/login');
	// An old tab posting a native form still needs its response rendered, including its receipt.
	if (request.method !== 'POST') redirect(303, '/pos');
	const user = await readKioskSession(platform, cookies, scope);
	if (!user) redirect(303, '/login');
	return { user, operationId: crypto.randomUUID() };
};
export const actions: Actions = {
	sale: async ({ request, cookies, platform }) => {
		const scope = parseKioskSession(cookies.get(SESSION_COOKIE));
		if (!scope) redirect(303, '/login');
		const fields = await request.formData();
		const id = fields.get('id');
		const products = fields.getAll('productId');
		const quantities = fields.getAll('qty');
		const prices = fields.getAll('unitPrice');
		const portions = fields.getAll('portion');
		if ([quantities, prices, portions].some((column) => column.length !== products.length))
			return fail(400, { message: 'Periksa data pembayaran.' });
		try {
			const sale = await acceptKioskSale(platform, cookies, scope, {
				id,
				shiftId: fields.get('shiftId'),
				payment: fields.get('payment'),
				cash: Number(fields.get('cash')),
				qrisConfirmed: fields.get('qrisConfirmed') === 'yes',
				lines: products.map((productId, index) => ({
					productId,
					qty: Number(quantities[index]),
					unitPrice: Number(prices[index]),
					portion: portions[index],
					addOnIds: fields.getAll('extra-' + index)
				}))
			});
			return { message: 'Penjualan tercatat di kios. Sinkronisasi pusat terpisah.', ...sale };
		} catch (cause) {
			if (!(cause instanceof DomainError)) throw cause;
			return fail(cause.status, {
				message: cause.message,
				...(cause.status === 409 || cause.status === 503 ? { saleId: id } : {})
			});
		}
	},
	close: legacyShiftAction('close'),
	open: legacyShiftAction('open')
};
