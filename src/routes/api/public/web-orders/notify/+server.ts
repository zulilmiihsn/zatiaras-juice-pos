import { branchForOutlet } from '$lib/server/branchResolver';
import { publishBranchEvent } from '$lib/server/realtimePublisher';
import { hasEmptyBody } from '$lib/server/requestBody';
import { apiKitError } from '$lib/server/resourceRouteHelpers';
import { requireWebOrdersBearer } from '../../_auth';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, url, platform }) => {
	requireWebOrdersBearer(request, platform);
	if (
		request.headers.has('cookie') ||
		url.searchParams.size !== 1 ||
		!(await hasEmptyBody(request))
	)
		throw apiKitError(400, 'Notifikasi pesanan tidak valid');
	const branch = branchForOutlet(url.searchParams.get('outlet') ?? '');
	if (!branch || branch !== platform?.env.BRANCH_ACCOUNT_IDENTITY)
		throw apiKitError(404, 'Outlet tidak dikenal');
	if (!platform.env.REALTIME_HUB) throw apiKitError(503, 'Notifikasi belum tersedia');
	// Request data never becomes part of the event. Cashiers re-read through their own session.
	await publishBranchEvent(platform.env, branch, 'web_orders', 'sync');
	return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
};
