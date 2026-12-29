import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { checkWebStock } from '$lib/server/webOrders/stockCheck';
import { apiKitError, httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import { readJsonBody, RequestBodyError } from '$lib/server/requestBody';
import { requireWebOrdersBearer } from '../../_auth';

export const POST: RequestHandler = async ({ request, url, platform }) => {
	requireWebOrdersBearer(request, platform);
	const outletId = url.searchParams.get('outlet');
	if (!outletId || url.searchParams.size !== 1 || request.headers.has('cookie'))
		throw apiKitError(400, 'Permintaan stok tidak valid.');
	try {
		const body = await readJsonBody(request);
		const result = await checkWebStock(platform, outletId, body);
		return json({ ok: true, outletId, ...result }, { headers: { 'cache-control': 'no-store' } });
	} catch (error) {
		if (error instanceof RequestBodyError) throw apiKitError(error.status, error.message);
		httpErrorFromDomain(error);
	}
};
