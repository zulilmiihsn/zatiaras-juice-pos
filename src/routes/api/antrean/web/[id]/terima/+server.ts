import { json } from '@sveltejs/kit';
import { requireAnyRole, requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import { apiKitError, httpErrorFromDomain, parseBody } from '$lib/server/resourceRouteHelpers';
import { acceptWebOrder } from '$lib/server/webOrders/useCase';
import type { RequestHandler } from './$types';

/** POST /api/antrean/web/[id]/terima: uang QRIS sudah cocok, jadikan penjualan POS dan mulai diproses. */
export const POST: RequestHandler = async ({ request, params, platform, locals }) => {
	const session = requireAuthSession(locals);
	requireAnyRole(session.role, ['kasir', 'pemilik']);
	const branch = requireSessionBranch(locals);
	const body = request.body ? await parseBody<{ verifiedKioskPayTotal?: unknown }>(request) : null;
	const verifiedKioskPayTotal = body?.verifiedKioskPayTotal;
	if (
		verifiedKioskPayTotal !== undefined &&
		(typeof verifiedKioskPayTotal !== 'number' ||
			!Number.isSafeInteger(verifiedKioskPayTotal) ||
			verifiedKioskPayTotal <= 0)
	) {
		throw apiKitError(400, 'Nominal konfirmasi QRIS tidak valid');
	}
	try {
		const data = await acceptWebOrder(
			platform,
			branch,
			{ userId: session.userId, username: session.username, role: session.role },
			params.id,
			{ verifiedKioskPayTotal }
		);
		return json({ ok: true, data });
	} catch (error) {
		httpErrorFromDomain(error);
	}
};
