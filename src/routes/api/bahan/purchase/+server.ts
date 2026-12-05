import { json } from '@sveltejs/kit';
import { requireSessionBranch, requireAnyRole } from '$lib/server/apiAuth';
import { apiKitError, httpErrorFromDomain, parseBody } from '$lib/server/resourceRouteHelpers';
import { executePurchaseForBranch } from '$lib/server/stock/branchPurchase';
import type { PurchaseInput } from '$lib/server/purchaseUseCase';
import type { RequestHandler } from './$types';

/**
 * POST /api/bahan/purchase — perintah kulakan atomik.
 * Mutasi stok, kas, dan HPP diproyeksikan bersama di cabang terkoordinasi.
 * Idempoten via operation_key. Pemilik saja, ikut stock policy.
 * Route tipis: DB di use case via BranchContext.
 */
export const POST: RequestHandler = async ({ request, platform, locals }) => {
	const branch = requireSessionBranch(locals);
	const session = locals.authSession!;
	requireAnyRole(session.role, ['pemilik']);

	const body = await parseBody<{ branch?: unknown; payload?: PurchaseInput }>(request);
	if (!body?.payload || typeof body.payload !== 'object' || Array.isArray(body.payload)) {
		throw apiKitError(400, 'Payload tidak valid');
	}

	// Preserve purchase session scope, termasuk admin; captured body bukan izin tenant baru.
	if (requireSessionBranch(locals, body.branch) !== branch) {
		throw apiKitError(403, 'Branch tidak sesuai session', 'BRANCH_FORBIDDEN');
	}
	try {
		const result = await executePurchaseForBranch(platform, branch, session, body.payload);
		return json(result);
	} catch (error) {
		httpErrorFromDomain(error);
	}
};
