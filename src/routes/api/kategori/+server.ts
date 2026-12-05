import { json } from '@sveltejs/kit';
import { requireAnyRole, requireSessionBranch } from '$lib/server/apiAuth';
import { payloadRows } from '$lib/server/dataApiHelpers';
import { parseDataLimit } from '$lib/server/dataPagination';
import {
	apiKitError,
	httpErrorFromDomain,
	parseBody,
	type WriteBody
} from '$lib/server/resourceRouteHelpers';
import {
	deleteKategoriRowForBranch,
	getKategoriListForBranch,
	insertKategoriRowsForBranch,
	updateKategoriRowForBranch
} from '$lib/server/services/catalogService';
import type { RequestHandler } from './$types';

/**
 * /api/kategori — CRUD kategori tenant-scoped.
 * Route tipis: auth + parse + respons; SQL di catalogService via BranchContext.
 */
export const GET: RequestHandler = async ({ url, platform, locals }) => {
	const branch = requireSessionBranch(locals, url.searchParams.get('branch'));
	const limit = parseDataLimit(url.searchParams.get('limit'));
	try {
		return json(await getKategoriListForBranch(platform, branch, limit));
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};

export const POST: RequestHandler = async ({ request, platform, locals }) => {
	const branch = requireSessionBranch(locals);
	const session = locals.authSession!;
	requireAnyRole(session.role, ['pemilik']);

	const body = await parseBody<WriteBody>(request);
	if (!body?.payload) throw apiKitError(400, 'Payload tidak valid');

	try {
		const rows = payloadRows(body.payload, branch);
		return json(await insertKategoriRowsForBranch(platform, branch, session, rows));
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};

export const PATCH: RequestHandler = async ({ request, platform, locals }) => {
	const branch = requireSessionBranch(locals);
	const session = locals.authSession!;
	requireAnyRole(session.role, ['pemilik']);

	const body = await parseBody<WriteBody>(request);
	if (!body?.payload || typeof body.payload !== 'object' || Array.isArray(body.payload)) {
		throw apiKitError(400, 'Payload tidak valid');
	}
	if (typeof body.where?.id !== 'string' || !body.where.id.trim()) {
		throw apiKitError(400, 'Payload / id tidak valid');
	}

	try {
		return json(
			await updateKategoriRowForBranch(
				platform,
				branch,
				session,
				body.where.id,
				body.payload as Record<string, unknown>
			)
		);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};

export const DELETE: RequestHandler = async ({ url, platform, locals }) => {
	const branch = requireSessionBranch(locals);
	const session = locals.authSession!;
	requireAnyRole(session.role, ['pemilik']);

	const id = url.searchParams.get('id');
	if (!id) throw apiKitError(400, 'id diperlukan');

	try {
		return json(await deleteKategoriRowForBranch(platform, branch, session, id));
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};
