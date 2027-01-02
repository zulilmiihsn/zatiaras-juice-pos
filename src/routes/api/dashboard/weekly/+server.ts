import { json } from '@sveltejs/kit';
import { stripCashierCosts } from '$lib/server/cashierCostAccess';
import { requireSessionBranch } from '$lib/server/apiAuth';
import { apiKitError, httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import { getWeeklyIncomeSummaryForBranch } from '$lib/server/dashboardQueries';
import { requirePageAccessForBranch } from '$lib/server/pageAccess';
import type { RequestHandler } from './$types';

/**
 * /api/dashboard/weekly — Ringkasan pemasukan harian untuk grafik mingguan.
 * Menggantikan dispatch dari /api/data?table=weekly_income_summary.
 * Route tipis: auth + parse + respons; SQL di dashboardQueries via BranchContext.
 */
export const GET: RequestHandler = async ({ url, platform, locals }) => {
	const branch = requireSessionBranch(locals, url.searchParams.get('branch'));
	await requirePageAccessForBranch(platform, branch, locals.authSession!, 'beranda');
	const start = url.searchParams.get('start');
	const end = url.searchParams.get('end');
	if (!start || !end) throw apiKitError(400, 'start dan end diperlukan');
	try {
		const rows = await getWeeklyIncomeSummaryForBranch(platform, branch, start, end);
		return json(
			rows.map((row) => stripCashierCosts(locals.authSession!.role, row)),
			{
				headers: { 'Cache-Control': 'private, no-store' }
			}
		);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};
