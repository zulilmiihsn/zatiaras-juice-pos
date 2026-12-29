import { json } from '@sveltejs/kit';
import { requireAuthSession, requireExactRole, requireSessionBranch } from '$lib/server/apiAuth';
import { httpErrorFromDomain, apiKitError } from '$lib/server/resourceRouteHelpers';
import { readJsonBody, RequestBodyError } from '$lib/server/requestBody';
import { replacementCatalog, submitReplacement } from '$lib/server/kiosk/ownerReplacement';
import type { RequestHandler } from './$types';

function ownerScope(locals: App.Locals, url: URL) {
	const session = requireAuthSession(locals);
	requireExactRole(session.role, ['pemilik']);
	const branch = requireSessionBranch(locals, url.searchParams.get('branch'));
	return { branch, actorId: session.userId };
}

const headers = { 'cache-control': 'private, no-store' };
export const GET: RequestHandler = async ({ locals, platform, url }) => {
	const { branch } = ownerScope(locals, url);
	try {
		return json(await replacementCatalog(platform, branch), { headers });
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};

export const POST: RequestHandler = async ({ locals, platform, url, request }) => {
	const { branch, actorId } = ownerScope(locals, url);
	try {
		const input = await readJsonBody(request, 128 * 1024);
		return json(await submitReplacement(platform, branch, actorId, input), { headers });
	} catch (cause) {
		if (cause instanceof RequestBodyError) apiKitError(cause.status, cause.message);
		httpErrorFromDomain(cause);
	}
};
