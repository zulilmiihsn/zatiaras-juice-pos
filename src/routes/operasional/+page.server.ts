import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import {
	closeKioskShift,
	openKioskShift,
	parseKioskSession,
	readKioskSession
} from '$lib/server/kiosk/kioskSession';
import { acceptKioskSale } from '$lib/server/kiosk/kioskSale';
import { DomainError } from '$lib/server/domainError';
import { SESSION_COOKIE } from '$lib/server/sessionStore';
export const load: PageServerLoad = async ({ cookies, platform, setHeaders }) => {
	setHeaders({ 'Cache-Control': 'private, no-store' });
	const scope = parseKioskSession(cookies.get(SESSION_COOKIE));
	const user = scope && (await readKioskSession(platform, cookies, scope));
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
	close: async ({ request, cookies, platform }) => {
		const scope = parseKioskSession(cookies.get(SESSION_COOKIE));
		if (!scope) redirect(303, '/login');
		const form = await request.formData();
		const id = form.get('id');
		if (typeof id !== 'string' || !/^[-\w]{1,128}$/.test(id) || form.get('confirm') !== 'yes')
			return fail(400, { message: 'Konfirmasi penutupan shift diperlukan.' });
		const result = await closeKioskShift(platform, cookies, scope, id, form.get('pin'));
		if (!result) redirect(303, '/login');
		switch (result.status) {
			case 'closed':
				return { message: 'Shift ditutup. Laporan pusat belum disinkronkan.' };
			case 'replayed':
				return { message: 'Shift itu sudah ditutup sebelumnya.' };
			case 'conflict':
				return fail(409, { message: 'Shift aktif sudah berubah. Periksa status kios.' });
			default:
				return fail(403, {
					message: 'PIN tutup toko belum terverifikasi. Periksa PIN atau coba lagi nanti.'
				});
		}
	},
	open: async ({ request, cookies, platform }) => {
		const scope = parseKioskSession(cookies.get(SESSION_COOKIE));
		if (!scope) redirect(303, '/login');
		const form = await request.formData();
		const raw = form.get('openingCash'),
			id = form.get('id');
		if (
			typeof raw !== 'string' ||
			!/^\d+$/.test(raw) ||
			!Number.isSafeInteger(Number(raw)) ||
			typeof id !== 'string' ||
			!/^[-\w]{1,128}$/.test(id)
		)
			return fail(400, { message: 'Periksa nominal modal awal.' });
		const result = await openKioskShift(platform, cookies, scope, id, Number(raw), form.get('pin'));
		if (!result) redirect(303, '/login');
		switch (result.status) {
			case 'replayed':
				return { message: 'Permintaan buka shift sudah diproses sebelumnya. Cek status kios.' };
			case 'opened':
			case 'already-open':
				return {
					message:
						'Pembukaan shift terkonfirmasi. Modal awal Rp' +
						Number(raw).toLocaleString('id-ID') +
						'.'
				};
			case 'conflict':
				return fail(409, {
					message: 'Modal berbeda dengan pembukaan sebelumnya. Tidak ada perubahan.'
				});
			case 'policy-blocked':
				return fail(403, {
					message: 'PIN buka toko belum terverifikasi. Periksa PIN atau coba lagi nanti.'
				});
			default:
				return fail(503, { message: 'Cabang belum dialihkan. Tidak ada shift baru.' });
		}
	}
};
