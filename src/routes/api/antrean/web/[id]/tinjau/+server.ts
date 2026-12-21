import { json } from '@sveltejs/kit';
import { requireAnyRole, requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import { apiKitError, httpErrorFromDomain, parseBody } from '$lib/server/resourceRouteHelpers';
import { reviewGroupOrder } from '$lib/server/webOrders/useCase';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, params, platform, locals }) => {
	const session = requireAuthSession(locals);
	requireAnyRole(session.role, ['kasir', 'pemilik']);
	const branch = requireSessionBranch(locals);
	const body = (await parseBody(request)) as { to?: unknown } | null;
	const to = body?.to;
	if (to !== 'APPROVED' && to !== 'REJECTED')
		throw apiKitError(400, 'Keputusan pesanan grup tidak valid');
	try {
		await reviewGroupOrder(platform, branch, params.id, to);
		return json({ ok: true });
	} catch (error) {
		httpErrorFromDomain(error);
	}
};
