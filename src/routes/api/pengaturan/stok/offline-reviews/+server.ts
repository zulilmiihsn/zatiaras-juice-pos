import { error as kitError, json } from '@sveltejs/kit';
import { requireAnyRole, requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import { httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import { loadBranchOfflineReviews } from '$lib/server/stock/stockOfflineReview';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url, platform, locals }) => {
	const session = requireAuthSession(locals);
	requireAnyRole(session.role, ['pemilik']);
	for (const key of url.searchParams.keys()) {
		if (key !== 'branch') throw kitError(400, `Parameter ${key} tidak dikenal`);
	}
	const branch = requireSessionBranch(locals, url.searchParams.get('branch'));
	try {
		const items = await loadBranchOfflineReviews(platform, branch);
		return json({ ok: true, data: { items } });
	} catch (error) {
		httpErrorFromDomain(error);
	}
};
