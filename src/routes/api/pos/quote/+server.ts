import { json } from '@sveltejs/kit';
import { isD1DailyLimit, dailyLimitResponse } from '$lib/server/d1DailyLimit';
import { DomainError, domainErrorResponse } from '$lib/server/domainError';
import { httpErrorFromDomain, parseBody } from '$lib/server/resourceRouteHelpers';
import { requireAnyRole, requireSessionBranch } from '$lib/server/apiAuth';
import { buildPosQuote } from '$lib/server/checkout/quoteUseCase';
import type { RequestHandler } from './$types';

/**
 * Quote POS: hitung ringkasan + token harga bertanda tangan.
 * Route hanya auth + parsing body + response; logika di quoteUseCase.
 * Route tipis: DB di use case via BranchContext.
 */
export const POST: RequestHandler = async ({ request, platform, locals }) => {
	const branch = requireSessionBranch(locals);
	const session = locals.authSession!;
	requireAnyRole(session.role, ['kasir', 'pemilik']);

	const body = await parseBody(request);
	try {
		return json(
			await buildPosQuote(platform, branch, { userId: session.userId, role: session.role }, body)
		);
	} catch (error) {
		if (isD1DailyLimit(error)) return dailyLimitResponse();
		if (error instanceof DomainError && error.retryAfterSeconds !== undefined) {
			return domainErrorResponse(error);
		}
		httpErrorFromDomain(error);
	}
};
