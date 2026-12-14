import { json } from '@sveltejs/kit';
import { httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import { loadPublicMenu } from '$lib/server/webOrders/publicMenu';
import { requireWebOrdersBearer } from '../_auth';
import type { RequestHandler } from './$types';

/**
 * GET /api/public/menu?outlet=<id outlet situs pesan>: menu dan ketersediaan, khusus baca.
 * Auth: Bearer WEB_ORDERS_TOKEN (rahasia yang sama dengan POS_API_TOKEN di situs pesan).
 */
export const GET: RequestHandler = async ({ request, url, platform }) => {
	requireWebOrdersBearer(request, platform);
	try {
		const data = await loadPublicMenu(platform, url.searchParams.get('outlet') ?? '');
		return json({ ok: true, ...data }, { headers: { 'cache-control': 'no-store' } });
	} catch (error) {
		httpErrorFromDomain(error);
	}
};
