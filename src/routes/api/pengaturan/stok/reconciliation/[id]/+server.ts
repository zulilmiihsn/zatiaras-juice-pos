import { json } from '@sveltejs/kit';
import { apiKitError, parseBody } from '$lib/server/resourceRouteHelpers';
import { requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import {
	mapReconciliationError,
	parseCreateReconciliationBody,
	requireReconciliationOwner
} from '$lib/server/stock/stockReconciliationApi';
import { cancelBranchStockReconciliation } from '$lib/server/stock/stockReconciliationBranch';
import type { RequestHandler } from './$types';

export const DELETE: RequestHandler = async ({ request, params, platform, locals }) => {
	const session = requireAuthSession(locals);
	requireReconciliationOwner(session.role);
	if (!params.id?.trim()) throw apiKitError(400, 'ID job rekonsiliasi wajib diisi');
	const body = parseCreateReconciliationBody(await parseBody(request));
	const branch = requireSessionBranch(locals, body.branch);
	try {
		const job = await cancelBranchStockReconciliation(platform, branch, session, params.id);
		return json({ ok: true, data: job });
	} catch (error) {
		mapReconciliationError(error);
	}
};
