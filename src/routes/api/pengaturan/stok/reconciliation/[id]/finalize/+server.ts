import { json } from '@sveltejs/kit';
import { apiKitError, parseBody } from '$lib/server/resourceRouteHelpers';
import { requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import {
	mapReconciliationError,
	parseFinalizeReconciliationBody,
	requireReconciliationOwner
} from '$lib/server/stock/stockReconciliationApi';
import { finalizeBranchStockReconciliation } from '$lib/server/stock/stockReconciliationBranch';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, params, platform, locals }) => {
	const session = requireAuthSession(locals);
	requireReconciliationOwner(session.role);
	if (!params.id?.trim()) throw apiKitError(400, 'ID job rekonsiliasi wajib diisi');
	const body = parseFinalizeReconciliationBody(await parseBody(request));
	const branch = requireSessionBranch(locals, body.branch);
	try {
		const job = await finalizeBranchStockReconciliation(
			platform,
			branch,
			session,
			params.id,
			body.expectedPolicyRevision,
			new Date().toISOString()
		);
		return json({ ok: true, data: job });
	} catch (error) {
		mapReconciliationError(error);
	}
};
