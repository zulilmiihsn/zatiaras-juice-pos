import { json } from '@sveltejs/kit';
import { constantTimeEqual } from '$lib/server/secureCompare';
import { apiKitError, httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import { loadPublicMenu } from '$lib/server/webOrders/publicMenu';
import { readWebOrdersToken } from '$lib/server/webOrders/client';
import type { RequestHandler } from './$types';

/**
 * GET /api/public/menu?outlet=<id outlet situs pesan>: menu dan ketersediaan, khusus baca.
 * Auth: Bearer WEB_ORDERS_TOKEN (rahasia yang sama dengan POS_API_TOKEN di situs pesan).
 */
export const GET: RequestHandler = async ({ request, url, platform }) => {
	const token = readWebOrdersToken(platform?.env as Record<string, unknown> | undefined);
	if (!token) throw apiKitError(503, 'Menu web belum tersambung');
	const sent = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
	if (!sent || !constantTimeEqual(sent, token)) throw apiKitError(401, 'Tidak diizinkan');
	try {
		const data = await loadPublicMenu(platform, url.searchParams.get('outlet') ?? '');
		return json({ ok: true, ...data }, { headers: { 'cache-control': 'no-store' } });
	} catch (error) {
		httpErrorFromDomain(error);
	}
};
