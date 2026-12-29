import { json } from '@sveltejs/kit';
import { apiKitError, parseBody } from '$lib/server/resourceRouteHelpers';
import { requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import {
	mapReconciliationError,
	parseCountReconciliationBody,
	requireReconciliationOwner
} from '$lib/server/stock/stockReconciliationApi';
import { updateBranchStockReconciliationCounts } from '$lib/server/stock/stockReconciliationBranch';
import type { RequestHandler } from './$types';

export const PUT: RequestHandler = async ({ request, params, platform, locals }) => {
	const session = requireAuthSession(locals);
	requireReconciliationOwner(session.role);
	if (!params.id?.trim()) throw apiKitError(400, 'ID job rekonsiliasi wajib diisi');
	const body = parseCountReconciliationBody(await parseBody(request));
	const branch = requireSessionBranch(locals, body.branch);
	try {
		const job = await updateBranchStockReconciliationCounts(
			platform,
			branch,
			session,
			params.id,
			body.items
		);
		return json({ ok: true, data: job });
	} catch (error) {
		mapReconciliationError(error);
	}
};
