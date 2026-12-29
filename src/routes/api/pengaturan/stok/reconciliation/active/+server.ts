import { json } from '@sveltejs/kit';
import { requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import { apiKitError } from '$lib/server/resourceRouteHelpers';
import { mapReconciliationError } from '$lib/server/stock/stockReconciliationApi';
import { loadBranchActiveReconciliation } from '$lib/server/stock/stockReconciliationBranch';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url, platform, locals }) => {
	const session = requireAuthSession(locals);
	if (session.role !== 'pemilik' && session.role !== 'admin') {
		throw apiKitError(403, 'Role tidak memiliki akses', 'FORBIDDEN');
	}
	for (const key of url.searchParams.keys()) {
		if (key !== 'branch') {
			throw apiKitError(400, `Parameter ${key} tidak dikenal`);
		}
	}
	const branch = requireSessionBranch(locals, url.searchParams.get('branch'));
	try {
		const job = await loadBranchActiveReconciliation(platform, branch);
		return json({ ok: true, data: { job } });
	} catch (error) {
		mapReconciliationError(error);
	}
};
