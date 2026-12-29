import { json } from '@sveltejs/kit';
import { parseBody } from '$lib/server/resourceRouteHelpers';
import { requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import {
	mapReconciliationError,
	parseCreateReconciliationBody,
	requireReconciliationOwner
} from '$lib/server/stock/stockReconciliationApi';
import { createBranchStockReconciliation } from '$lib/server/stock/stockReconciliationBranch';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, platform, locals }) => {
	const session = requireAuthSession(locals);
	requireReconciliationOwner(session.role);
	const body = parseCreateReconciliationBody(await parseBody(request));
	const branch = requireSessionBranch(locals, body.branch);
	try {
		const job = await createBranchStockReconciliation(
			platform,
			branch,
			session,
			new Date().toISOString()
		);
		return json({ ok: true, data: job });
	} catch (error) {
		mapReconciliationError(error);
	}
};
