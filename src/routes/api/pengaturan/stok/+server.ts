import { json } from '@sveltejs/kit';
import { apiKitError, httpErrorFromDomain, parseBody } from '$lib/server/resourceRouteHelpers';
import { requireAnyRole, requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import { isOwnerRole } from '$lib/utils/roles';
import {
	loadBranchStockPolicy,
	updateBranchStockPolicy
} from '$lib/server/stock/branchStockPolicy';
import type { StockPolicyMode } from '$lib/server/stock/stockPolicy';
import type { RequestHandler } from './$types';

const BODY_FIELDS = new Set(['branch', 'expected_revision', 'mode']);

function validateQuery(url: URL): void {
	for (const key of url.searchParams.keys()) {
		if (key !== 'branch') throw apiKitError(400, `Parameter ${key} tidak dikenal`);
	}
	if (url.searchParams.getAll('branch').length > 1) {
		throw apiKitError(400, 'Parameter branch hanya boleh dikirim satu kali');
	}
}

function parsePutBody(value: unknown): {
	branch: string;
	expected_revision: number;
	mode: StockPolicyMode;
} {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw apiKitError(400, 'Body pengaturan stok tidak valid');
	}
	const body = value as Record<string, unknown>;
	const keys = Object.keys(body);
	if (keys.some((key) => !BODY_FIELDS.has(key)) || keys.length !== BODY_FIELDS.size) {
		throw apiKitError(400, 'Body hanya boleh memuat branch, expected_revision, dan mode');
	}
	if (typeof body.branch !== 'string' || body.branch.trim() === '') {
		throw apiKitError(400, 'Branch wajib diisi');
	}
	if (
		typeof body.expected_revision !== 'number' ||
		!Number.isSafeInteger(body.expected_revision) ||
		body.expected_revision < 0
	) {
		throw apiKitError(400, 'expected_revision harus bilangan bulat nonnegatif');
	}
	if (body.mode !== 'tracked' && body.mode !== 'ignored') {
		throw apiKitError(400, 'Mode stok harus tracked atau ignored');
	}
	return {
		branch: body.branch,
		expected_revision: body.expected_revision,
		mode: body.mode
	};
}

export const GET: RequestHandler = async ({ url, platform, locals }) => {
	const session = requireAuthSession(locals);
	requireAnyRole(session.role, ['kasir', 'pemilik']);
	validateQuery(url);
	const branch = requireSessionBranch(locals, url.searchParams.get('branch'));
	try {
		const policy = await loadBranchStockPolicy(platform, branch);
		return json({
			ok: true,
			data: {
				can_manage_policy: isOwnerRole(session.role),
				...policy
			}
		});
	} catch (error) {
		httpErrorFromDomain(error);
	}
};

export const PUT: RequestHandler = async ({ request, platform, locals }) => {
	const session = requireAuthSession(locals);
	requireAnyRole(session.role, ['pemilik']);
	const parsed = parsePutBody(await parseBody(request));
	const branch = requireSessionBranch(locals, parsed.branch);

	try {
		const result = await updateBranchStockPolicy(platform, branch, session, {
			expectedRevision: parsed.expected_revision,
			mode: parsed.mode,
			actor: { userId: session.userId, role: session.role },
			now: new Date().toISOString()
		});
		return json({ ok: true, data: result.policy });
	} catch (error) {
		httpErrorFromDomain(error);
	}
};
