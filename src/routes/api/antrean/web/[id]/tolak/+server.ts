import { json } from '@sveltejs/kit';
import { requireAnyRole, requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import { httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import { rejectWebOrder } from '$lib/server/webOrders/useCase';
import type { RequestHandler } from './$types';

/** POST /api/antrean/web/[id]/tolak: pembayaran tidak ditemukan atau pesanan dibatalkan. */
export const POST: RequestHandler = async ({ params, platform, locals }) => {
	const session = requireAuthSession(locals);
	requireAnyRole(session.role, ['kasir', 'pemilik']);
	const branch = requireSessionBranch(locals);
	try {
		await rejectWebOrder(platform, branch, params.id);
		return json({ ok: true });
	} catch (error) {
		httpErrorFromDomain(error);
	}
};
