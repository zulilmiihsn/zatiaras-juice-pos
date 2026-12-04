import { json, error as kitError } from '@sveltejs/kit';
import { requireSessionBranch } from '$lib/server/apiAuth';
import { httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import { buildLaporanAggregateForBranch } from '$lib/server/reportQueries';
import { requirePageAccessForBranch } from '$lib/server/pageAccess';
import type { RequestHandler } from './$types';

/**
 * /api/reports/aggregate — Laporan ter-agregasi dari tabel harian + buku_kas manual.
 * Menggantikan dispatch dari /api/data?table=laporan_aggregate.
 * Mengembalikan LaporanAggregate (summary, pemasukanUsaha, pemasukanLain, bebanUsaha, bebanLain, transactions).
 * Route tipis: auth + parse + respons; SQL di reportQueries via BranchContext.
 */
export const GET: RequestHandler = async ({ url, platform, locals }) => {
	const branch = requireSessionBranch(locals, url.searchParams.get('branch'));
	const session = locals.authSession!;
	const access = await requirePageAccessForBranch(platform, branch, session, 'laporan');
	const startDate = url.searchParams.get('start_date');
	const endDate = url.searchParams.get('end_date');
	if (
		!startDate ||
		!endDate ||
		!/^\d{4}-\d{2}-\d{2}$/.test(startDate) ||
		!/^\d{4}-\d{2}-\d{2}$/.test(endDate) ||
		startDate > endDate
	) {
		throw kitError(400, 'Rentang tanggal tidak valid');
	}
	try {
		const data = await buildLaporanAggregateForBranch(platform, branch, startDate, endDate);
		const headers = new Headers({ 'Cache-Control': 'private, no-store' });
		if (access.offlineSummary)
			headers.set('X-Zpos-Offline-Summary', encodeURIComponent(session.userId));
		return json(data, { headers });
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};
