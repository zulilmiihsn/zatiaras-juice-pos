import { json } from '@sveltejs/kit';
import { stripCashierCosts } from '$lib/server/cashierCostAccess';
import { requireSessionBranch } from '$lib/server/apiAuth';
import { apiKitError, httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import { getDashboardStatsForBranch } from '$lib/server/dashboardQueries';
import { requirePageAccessForBranch } from '$lib/server/pageAccess';
import type { RequestHandler } from './$types';

/**
 * /api/dashboard/stats — Statistik dashboard dari tabel ringkasan harian.
 * Menggantikan dispatch dari /api/data?table=dashboard_stats.
 * Mengembalikan { summary: [...] } (array daily_sales_summary rows).
 * Route tipis: auth + parse + respons; SQL di dashboardQueries via BranchContext.
 */
export const GET: RequestHandler = async ({ url, platform, locals }) => {
	const branch = requireSessionBranch(locals, url.searchParams.get('branch'));
	const session = locals.authSession!;
	const access = await requirePageAccessForBranch(platform, branch, session, 'beranda');
	const start = url.searchParams.get('start');
	const end = url.searchParams.get('end');
	if (!start || !end) throw apiKitError(400, 'start dan end diperlukan');
	try {
		const data = await getDashboardStatsForBranch(platform, branch, start, end);
		const headers = new Headers({ 'Cache-Control': 'private, no-store' });
		if (access.offlineSummary)
			headers.set('X-Zpos-Offline-Summary', encodeURIComponent(session.userId));
		return json(
			{ summary: data.summary.map((row) => stripCashierCosts(session.role, row)) },
			{ headers }
		);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};
