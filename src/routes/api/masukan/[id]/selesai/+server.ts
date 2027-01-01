import { json } from '@sveltejs/kit';
import { requireAnyRole, requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import { httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import { finishCustomerFeedback } from '$lib/server/webOrders/feedback';
import type { RequestHandler } from './$types';

/** POST /api/masukan/[id]/selesai: pemilik sudah menindaklanjuti masukan ini. */
export const POST: RequestHandler = async ({ params, platform, locals }) => {
	const session = requireAuthSession(locals);
	requireAnyRole(session.role, ['pemilik']);
	const branch = requireSessionBranch(locals);
	try {
		await finishCustomerFeedback(platform, branch, params.id);
		return json({ ok: true });
	} catch (error) {
		httpErrorFromDomain(error);
	}
};
