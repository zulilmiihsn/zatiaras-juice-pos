import { json } from '@sveltejs/kit';
import { requireAnyRole, requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import { httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import { listCustomerFeedback } from '$lib/server/webOrders/feedback';
import type { RequestHandler } from './$types';

/** GET /api/masukan: masukan pelanggan dari website untuk cabang ini, khusus pemilik. */
export const GET: RequestHandler = async ({ platform, locals }) => {
	const session = requireAuthSession(locals);
	requireAnyRole(session.role, ['pemilik']);
	const branch = requireSessionBranch(locals);
	try {
		return json(
			{ data: await listCustomerFeedback(platform, branch) },
			{ headers: { 'cache-control': 'no-store' } }
		);
	} catch (error) {
		httpErrorFromDomain(error);
	}
};
