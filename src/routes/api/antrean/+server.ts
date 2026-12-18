import { json } from '@sveltejs/kit';
import { requireAnyRole, requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import { listProduction } from '$lib/server/orderQueue/productionService';
import { apiKitError, httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import {
	countPendingOrders,
	countProductionBadge,
	listOrderQueue,
	resolveOrderQueueDb
} from '$lib/server/orderQueue/useCase';
import type { RequestHandler } from './$types';

/**
 * GET /api/antrean — daftar pesanan POS per cabang untuk layar Antrean.
 * Query: state=pending|processing|done (default pending), limit 1-100 (default 50), cursor opak.
 * count_only=1 mengembalikan total pesanan aktif (masuk + diproses) tanpa detail.
 * Route tipis: auth + parse + delegasi ke orderQueue use case.
 */
export const GET: RequestHandler = async ({ url, platform, locals }) => {
	const session = requireAuthSession(locals);
	requireAnyRole(session.role, ['kasir', 'pemilik']);
	const branch = requireSessionBranch(locals, url.searchParams.get('branch'));
	try {
		if (
			url.searchParams.get('production') === 'only' &&
			url.searchParams.get('count_only') !== '1'
		) {
			const data = await listProduction(platform, branch, url.searchParams.get('before'));
			return json({ ok: true, data }, { headers: { 'Cache-Control': 'private, no-store' } });
		}
		const db = resolveOrderQueueDb(platform, branch);
		if (url.searchParams.get('count_only') === '1') {
			const combined = url.searchParams.get('production') === '1';
			if (
				combined &&
				(url.searchParams.get('branch') !== branch ||
					session.branch !== branch ||
					url.searchParams.get('user') !== session.userId)
			)
				apiKitError(403, 'Identitas sesi antrean berubah.');
			const data = combined
				? await countProductionBadge(db, branch, await listProduction(platform, branch))
				: { pending_count: await countPendingOrders(db, branch) };
			return json({ ok: true, data }, { headers: { 'Cache-Control': 'private, no-store' } });
		}
		// Read the pending journal first. If projection wins the race the D1 row takes precedence.
		const production =
			url.searchParams.get('production') === '1'
				? await listProduction(platform, branch, url.searchParams.get('before')).catch(() => null)
				: undefined;
		const data = await listOrderQueue(db, branch, {
			state: url.searchParams.get('state'),
			limit: url.searchParams.get('limit'),
			cursor: url.searchParams.get('cursor')
		});
		return json(
			{ ok: true, data: { ...data, production } },
			{ headers: { 'Cache-Control': 'private, no-store' } }
		);
	} catch (error) {
		httpErrorFromDomain(error);
	}
};
