import { json } from '@sveltejs/kit';
import { isD1DailyLimit, dailyLimitResponse } from '$lib/server/d1DailyLimit';
import { DomainError, domainErrorResponse } from '$lib/server/domainError';
import { httpErrorFromDomain, parseBody } from '$lib/server/resourceRouteHelpers';
import { requireAnyRole, requireSessionBranch } from '$lib/server/apiAuth';
import { executeCheckoutForBranch } from '$lib/server/checkout/checkoutUseCase';
import type { RequestHandler } from './$types';

/**
 * Checkout POS otoritatif server.
 * Route hanya auth cabang, role, parsing body, panggil use case,
 * dan petakan hasil/error ke HTTP. Orkestrasi di checkoutUseCase.
 * Route tipis: DB di use case via BranchContext.
 */
export const POST: RequestHandler = async ({ request, platform, locals }) => {
	const branch = requireSessionBranch(locals);
	const session = locals.authSession!;
	requireAnyRole(session.role, ['kasir', 'pemilik']);

	const rawBody = await parseBody(request);
	try {
		const result = await executeCheckoutForBranch(
			platform,
			branch,
			{ userId: session.userId, username: session.username, role: session.role },
			rawBody
		);
		return json(
			{ ok: true, idempotent: result.idempotent, data: result.data },
			{ headers: result.d1Meta ? { 'x-d1-meta': result.d1Meta } : undefined }
		);
	} catch (error) {
		if (isD1DailyLimit(error)) return dailyLimitResponse();
		if (error instanceof DomainError && error.retryAfterSeconds !== undefined) {
			return domainErrorResponse(error);
		}
		httpErrorFromDomain(error);
	}
};
