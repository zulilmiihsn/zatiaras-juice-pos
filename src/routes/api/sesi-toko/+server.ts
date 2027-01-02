import { isHttpError, json } from '@sveltejs/kit';
import { requireSessionBranch, requireAnyRole, requireExactRole } from '$lib/server/apiAuth';
import { payloadRows } from '$lib/server/dataApiHelpers';
import {
	apiKitError,
	httpErrorFromDomain,
	parseBody,
	type WriteBody
} from '$lib/server/resourceRouteHelpers';
import {
	requirePageAccessForBranch,
	requireSessionReadAccessForBranch
} from '$lib/server/pageAccess';
import { parseDataLimit } from '$lib/server/dataPagination';
import {
	getSesiTokoListForBranch,
	getSesiSummaryForBranch,
	insertSesiTokoRowsForBranch,
	updateSesiTokoRowForBranch
} from '$lib/server/services/sesiTokoService';
import {
	changeOwnerKioskShift,
	getOwnerShiftControl,
	recoverOwnerShiftPin
} from '$lib/server/kiosk/ownerKioskShift';
import { readJsonBody } from '$lib/server/requestBody';
import type { RequestHandler } from './$types';

const noStore = { headers: { 'Cache-Control': 'no-store' } };

async function isShiftHistoryLocked(
	platform: App.Platform | undefined,
	branch: ReturnType<typeof requireSessionBranch>,
	session: NonNullable<App.Locals['authSession']>
) {
	if (session.role !== 'kasir') return false;
	try {
		await requirePageAccessForBranch(platform, branch, session, 'laporan');
		return false;
	} catch (cause) {
		if (!isHttpError(cause, 403) || cause.body.message !== 'PIN_REQUIRED') throw cause;
		return true;
	}
}

async function changeKioskShift(
	{ request, platform, locals }: Parameters<RequestHandler>[0],
	action: 'open' | 'close'
) {
	const branch = requireSessionBranch(locals, new URL(request.url).searchParams.get('branch'));
	const session = locals.authSession!;
	requireExactRole(session.role, ['pemilik']);
	try {
		return json(
			await changeOwnerKioskShift(
				platform,
				branch,
				session.userId,
				action,
				await parseBody<unknown>(request)
			),
			noStore
		);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
}

/**
 * /api/sesi-toko — Resource route controller untuk tabel `sesi_toko` (buka/tutup toko).
 * Menangani HTTP auth, validasi request, dan delegasi ke sesiTokoService.
 * Route tipis: auth + parse + respons; SQL di service via BranchContext.
 */
export const GET: RequestHandler = async ({ url, platform, locals }) => {
	const branch = requireSessionBranch(locals, url.searchParams.get('branch'));
	const session = locals.authSession!;
	try {
		if (url.searchParams.get('control') === '1') {
			requireExactRole(locals.authSession!.role, ['pemilik']);
			return json(await getOwnerShiftControl(platform, branch), noStore);
		}
		if (url.searchParams.get('summary') === '1' || url.searchParams.get('summary') === 'true') {
			const sid = url.searchParams.get('id');
			if (!sid) throw apiKitError(400, 'id sesi diperlukan');
			if (await isShiftHistoryLocked(platform, branch, session)) {
				const [current] = await getSesiTokoListForBranch(platform, branch, sid, null, 1, true);
				if (!current) throw apiKitError(403, 'PIN_REQUIRED');
			}
			await requireSessionReadAccessForBranch(platform, branch, session, sid, 'beranda');
			const summary = await getSesiSummaryForBranch(platform, branch, sid);
			if (!summary) throw apiKitError(404, 'Sesi tidak ditemukan');
			return json(summary, noStore);
		}
		const limit = parseDataLimit(url.searchParams.get('limit'));
		const id = url.searchParams.get('id');
		const active = url.searchParams.get('is_active');

		const currentOnly =
			active !== 'true' && (await isShiftHistoryLocked(platform, branch, session));
		const rows = await getSesiTokoListForBranch(platform, branch, id, active, limit, currentOnly);
		return json(rows, noStore);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};

export const POST: RequestHandler = async (event) => {
	const { request, platform, locals } = event;
	if (new URL(request.url).searchParams.get('control') === '1')
		return changeKioskShift(event, 'open');
	const branch = requireSessionBranch(locals);
	const session = locals.authSession!;
	requireAnyRole(session.role, ['kasir', 'pemilik']);

	const body = await parseBody<WriteBody>(request);
	if (!body?.payload) throw apiKitError(400, 'Payload tidak valid');

	await requirePageAccessForBranch(platform, branch, session, 'beranda');

	try {
		const rows = payloadRows(body.payload, branch);
		const result = await insertSesiTokoRowsForBranch(platform, branch, session, rows);
		return json(result);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};

export const PUT: RequestHandler = async ({ url, request, locals, platform }) => {
	if (url.searchParams.get('control') !== '1') throw apiKitError(404, 'Aksi tidak tersedia.');
	const branch = requireSessionBranch(locals, url.searchParams.get('branch'));
	const session = locals.authSession!;
	requireExactRole(session.role, ['pemilik']);
	try {
		return json(
			await recoverOwnerShiftPin(platform, branch, session, await readJsonBody(request, 2048)),
			noStore
		);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};

export const PATCH: RequestHandler = async (event) => {
	const { request, platform, locals } = event;
	if (new URL(request.url).searchParams.get('control') === '1')
		return changeKioskShift(event, 'close');
	const branch = requireSessionBranch(locals);
	const session = locals.authSession!;
	requireAnyRole(session.role, ['kasir', 'pemilik']);

	const body = await parseBody<WriteBody>(request);
	if (!body?.payload || !body.where?.id) throw apiKitError(400, 'Payload / id tidak valid');

	await requirePageAccessForBranch(platform, branch, session, 'beranda');

	try {
		const result = await updateSesiTokoRowForBranch(
			platform,
			branch,
			session,
			String(body.where.id),
			body.payload as Record<string, unknown>
		);
		return json(result);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};
