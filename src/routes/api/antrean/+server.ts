import { json } from '@sveltejs/kit';
import { requireAnyRole, requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import { httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import { listOrderQueue, resolveOrderQueueDb } from '$lib/server/orderQueue/useCase';
import type { RequestHandler } from './$types';

/**
 * GET /api/antrean — daftar pesanan POS per cabang untuk layar Antrean.
 * Query: state=pending|processing|done (default pending), limit 1-100 (default 50), cursor opak.
 * Route tipis: auth + parse + delegasi ke orderQueue use case.
 */
export const GET: RequestHandler = async ({ url, platform, locals }) => {
	const session = requireAuthSession(locals);
	requireAnyRole(session.role, ['kasir', 'pemilik']);
	const branch = requireSessionBranch(locals, url.searchParams.get('branch'));
	try {
		const db = resolveOrderQueueDb(platform, branch);
		const data = await listOrderQueue(db, branch, {
			state: url.searchParams.get('state'),
			limit: url.searchParams.get('limit'),
			cursor: url.searchParams.get('cursor')
		});
		return json({ ok: true, data });
	} catch (error) {
		httpErrorFromDomain(error);
	}
};
