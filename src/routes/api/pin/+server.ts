import { json } from '@sveltejs/kit';
import { httpErrorFromDomain, parseBody } from '$lib/server/resourceRouteHelpers';
import { requireAnyRole, requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import {
	changePinForBranch,
	resetPinWithOwnerPasswordForBranch
} from '$lib/server/services/pinService';
import type { RequestHandler } from './$types';

/**
 * Ganti PIN cabang (pemilik).
 * Route hanya auth + parsing + response; logika di pinService.
 * Route tipis: DB di service via BranchContext.
 */
export const PATCH: RequestHandler = async ({ request, platform, locals }) => {
	const session = requireAuthSession(locals);
	requireAnyRole(session.role, ['pemilik']);
	const branch = requireSessionBranch(locals);
	const body = (await parseBody(request)) as {
		currentPin?: unknown;
		newPin?: unknown;
	} | null;
	const currentPin = typeof body?.currentPin === 'string' ? body.currentPin : '';
	const newPin = typeof body?.newPin === 'string' ? body.newPin : '';

	try {
		return json(await changePinForBranch(platform, branch, session, currentPin, newPin));
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};

/**
 * Reset PIN cabang (pemilik) dengan verifikasi password akun pemilik saat lupa PIN lama.
 */
export const POST: RequestHandler = async ({ request, platform, locals }) => {
	const session = requireAuthSession(locals);
	requireAnyRole(session.role, ['pemilik']);
	const branch = requireSessionBranch(locals);
	const body = (await parseBody(request)) as {
		ownerPassword?: unknown;
		newPin?: unknown;
	} | null;
	const ownerPassword = typeof body?.ownerPassword === 'string' ? body.ownerPassword : '';
	const newPin = typeof body?.newPin === 'string' ? body.newPin : '';

	try {
		return json(
			await resetPinWithOwnerPasswordForBranch(platform, branch, session, ownerPassword, newPin)
		);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};
