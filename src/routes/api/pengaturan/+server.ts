import { json } from '@sveltejs/kit';
import { requireSessionBranch, requireAnyRole } from '$lib/server/apiAuth';
import {
	apiKitError,
	httpErrorFromDomain,
	parseBody,
	type WriteBody
} from '$lib/server/resourceRouteHelpers';
import {
	getPengaturanForBranch,
	insertPengaturanRowsForBranch,
	updatePengaturanRowForBranch
} from '$lib/server/services/pengaturanService';
import type { RequestHandler } from './$types';

/**
 * /api/pengaturan — Resource route controller untuk tabel `pengaturan` (1 row per cabang).
 * Menangani HTTP auth, validasi request, dan delegasi ke pengaturanService.
 * Route tipis: auth + parse + respons; SQL di service via BranchContext.
 */
export const GET: RequestHandler = async ({ url, platform, locals }) => {
	const branch = requireSessionBranch(locals, url.searchParams.get('branch'));

	try {
		const rows = await getPengaturanForBranch(platform, branch);
		return json(rows);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};

function checkCashierRequest(request: Request, branch: string, body: WriteBody) {
	const query = new URL(request.url).searchParams;
	if (
		query.getAll('branch').some((value) => value !== branch) ||
		(body.branch !== undefined && body.branch !== branch)
	) {
		throw apiKitError(403, 'Cabang tidak sesuai sesi', 'BRANCH_FORBIDDEN');
	}
	const update = request.method === 'PATCH';
	const allowed = update ? ['branch', 'payload', 'where', 'expected'] : ['branch', 'payload'];
	if (Object.keys(body).some((key) => !allowed.includes(key)))
		throw apiKitError(400, 'Format permintaan tidak valid');
	if (update) {
		const id = body.where?.id;
		if (
			typeof id !== 'string' ||
			!id.trim() ||
			id.length > 128 ||
			/\p{Cc}/u.test(id) ||
			Object.keys(body.where ?? {}).some((key) => key !== 'id')
		) {
			throw apiKitError(400, 'ID pengaturan tidak valid');
		}
	}
}

export const POST: RequestHandler = async ({ request, platform, locals }) => {
	const branch = requireSessionBranch(locals);
	const session = locals.authSession!;
	requireAnyRole(session.role, ['pemilik', 'kasir']);

	const body = await parseBody<WriteBody>(request);
	if (!body?.payload) throw apiKitError(400, 'Payload tidak valid');

	if (session.role === 'kasir') checkCashierRequest(request, branch, body);
	const requestedRows = Array.isArray(body.payload) ? body.payload : [body.payload];

	try {
		const result = await insertPengaturanRowsForBranch(platform, branch, session, requestedRows);
		return json(result);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};

export const PATCH: RequestHandler = async ({ request, platform, locals }) => {
	const branch = requireSessionBranch(locals);
	const session = locals.authSession!;
	requireAnyRole(session.role, ['pemilik', 'kasir']);

	const body = await parseBody<WriteBody & { expected?: unknown }>(request);
	if (!body?.payload || body.where?.id == null) throw apiKitError(400, 'Payload / id tidak valid');

	if (session.role === 'kasir') checkCashierRequest(request, branch, body);
	const idStr = String(body.where!.id);

	try {
		const result = await updatePengaturanRowForBranch(
			platform,
			branch,
			session,
			idStr,
			body.payload as Record<string, unknown>,
			body.expected
		);
		return json(result);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};
