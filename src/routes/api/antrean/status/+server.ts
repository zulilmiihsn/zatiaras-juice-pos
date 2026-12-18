import { json } from '@sveltejs/kit';
import { apiKitError, httpErrorFromDomain, parseBody } from '$lib/server/resourceRouteHelpers';
import { requireAnyRole, requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import { completeProduction } from '$lib/server/orderQueue/productionService';
import { resolveOrderQueueDb, transitionOrderPreparation } from '$lib/server/orderQueue/useCase';
import type { RequestHandler } from './$types';

/**
 * POST /api/antrean/status — Proses / Selesai / Buka kembali satu pesanan.
 * Body: { idempotency_key, target: pending|processing|done, expected_revision }.
 * Cabang selalu dari session; isi branch di body diabaikan.
 */
export const POST: RequestHandler = async ({ request, platform, locals }) => {
	const session = requireAuthSession(locals);
	requireAnyRole(session.role, ['kasir', 'pemilik']);
	const branch = requireSessionBranch(locals);
	const body = (await parseBody(request)) as {
		idempotency_key?: unknown;
		target?: unknown;
		expected_revision?: unknown;
		production?: unknown;
		expectedBranch?: unknown;
		expectedUserId?: unknown;
	} | null;
	if (!body || typeof body !== 'object') throw apiKitError(400, 'Body status antrean tidak valid');
	try {
		if (
			body.production === true &&
			(body.expectedBranch !== branch || body.expectedUserId !== session.userId)
		)
			throw apiKitError(403, 'Identitas kasir tidak sesuai.');
		if (body.production === true)
			return json({
				ok: true,
				data: await completeProduction(platform, branch, session.userId, body)
			});
		const db = resolveOrderQueueDb(platform, branch);
		const data = await transitionOrderPreparation(
			db,
			branch,
			{ userId: session.userId, role: session.role },
			body,
			platform
		);
		return json({ ok: true, data });
	} catch (error) {
		httpErrorFromDomain(error);
	}
};
