import { json } from '@sveltejs/kit';
import { httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import { loadPublicMenu } from '$lib/server/webOrders/publicMenu';
import { readWebOrdersConfig } from '$lib/server/webOrders/client';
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
		// Older backends can serve a menu but drop kiosk orders without a unique code.
		const webOrderIntake = Boolean(readWebOrdersConfig(platform?.env));
		return json(
			{ ok: true, ...data, webOrderIntake },
			{ headers: { 'cache-control': 'no-store' } }
		);
	} catch (error) {
		httpErrorFromDomain(error);
	}
};
