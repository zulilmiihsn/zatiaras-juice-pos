import { json } from '@sveltejs/kit';
import { apiKitError, httpErrorFromDomain, parseBody } from '$lib/server/resourceRouteHelpers';
import { requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import { verifyPinForBranch } from '$lib/server/services/pinService';
import { getPageUnlockExpiresAt } from '$lib/server/pageAccess';
import type { RequestHandler } from './$types';

/** `expiresInMs` lets a client with a skewed clock measure the unlock from its own clock. */
function unlockPayload(expiresAt: number) {
	return { ok: true, expiresAt, expiresInMs: Math.max(0, expiresAt - Date.now()) };
}

export const GET: RequestHandler = async ({ locals, url }) => {
	const session = requireAuthSession(locals);
	requireSessionBranch(locals, url.searchParams.get('branch'));
	if (session.role !== 'kasir') throw apiKitError(403, 'Verifikasi PIN hanya untuk kasir');
	return json(unlockPayload(getPageUnlockExpiresAt(session)), {
		headers: { 'Cache-Control': 'no-store' }
	});
};

/**
 * Verifikasi PIN kasir untuk buka halaman terkunci.
 * Route hanya auth + parsing + response; logika di pinService.
 * Route tipis: DB di service via BranchContext.
 */
export const POST: RequestHandler = async ({ request, platform, locals }) => {
	const session = requireAuthSession(locals);
	const branch = requireSessionBranch(locals);
	if (session.role !== 'kasir') throw apiKitError(403, 'Verifikasi PIN hanya untuk kasir');

	const body = (await parseBody(request)) as { pin?: unknown; page?: unknown } | null;
	const pin = typeof body?.pin === 'string' ? body.pin : '';

	let result;
	try {
		result = await verifyPinForBranch(platform, branch, session, pin, body?.page);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
	if (!result.ok) {
		const code =
			result.status === 503
				? 'RATE_LIMITER_UNAVAILABLE'
				: result.status === 429
					? 'RATE_LIMITED'
					: result.status === 403
						? 'FORBIDDEN'
						: 'VALIDATION_ERROR';
		return json(
			{
				success: false,
				ok: false,
				code,
				message: result.message,
				...(result.retryAfterSeconds !== undefined
					? { retryAfterSeconds: result.retryAfterSeconds }
					: {})
			},
			{
				status: result.status,
				...(result.retryAfterSeconds !== undefined
					? { headers: { 'Retry-After': String(result.retryAfterSeconds) } }
					: {})
			}
		);
	}
	return json(unlockPayload(result.expiresAt));
};
