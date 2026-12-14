import { json } from '@sveltejs/kit';
import { requireSessionBranch, requireAnyRole } from '$lib/server/apiAuth';
import { payloadRows } from '$lib/server/dataApiHelpers';
import { decodeDataCursor, parseDataLimit } from '$lib/server/dataPagination';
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
import {
	getBukuKasListForBranch,
	insertBukuKasRowsForBranch,
	updateBukuKasRowForBranch,
	deleteBukuKasRowForBranch,
	deleteBukuKasByTransactionForBranch
} from '$lib/server/services/bukuKasService';
import type { BranchContext } from '$lib/server/branchResolver';
import type { RequestHandler } from './$types';

/**
 * /api/buku-kas — Resource route controller untuk tabel `buku_kas`.
 * Menangani HTTP auth, validasi request, dan delegasi ke bukuKasService.
 * Route tipis: auth + parse + respons; SQL di service via BranchContext.
 */
export const GET: RequestHandler = async ({ url, platform, locals }) => {
	const branch = requireSessionBranch(locals, url.searchParams.get('branch'));
	const session = locals.authSession!;

	const idSesiToko = url.searchParams.get('id_sesi_toko');
	const sumber = url.searchParams.get('sumber');
	let offlineCatat = false;

	// Laci shift berjalan selalu terbaca kasir; shift lain mengikuti kunci halaman catat.
	// Query pos (grafik omzet mingguan dashboard) cukup dengan beranda atau catat terbuka.
	if (idSesiToko) {
		await requireSessionReadAccessForBranch(platform, branch, session, idSesiToko, 'catat');
	} else {
		if (sumber === 'pos') {
			const isUnlocked =
				session.role !== 'kasir' ||
				(Number(session.unlockExpiresAt || 0) > Date.now() &&
					Boolean(
						session.unlockedPages?.includes('beranda') || session.unlockedPages?.includes('catat')
					));
			if (!isUnlocked) {
				await requirePageAccessForBranch(platform, branch, session, 'beranda');
			}
		} else {
			const access = await requirePageAccessForBranch(platform, branch, session, 'catat');
			offlineCatat = sumber === 'catat' && access.offlineSummary;
		}
	}

	const limit = parseDataLimit(url.searchParams.get('limit'));
	const cursor = decodeDataCursor(url.searchParams.get('cursor'));
	const cursorPagination = url.searchParams.get('pagination') === 'cursor' || cursor !== null;

	const filter = {
		startTime: url.searchParams.get('start'),
		endTime: url.searchParams.get('end'),
		sumber: url.searchParams.get('sumber'),
		tipe: url.searchParams.get('tipe'),
		id: url.searchParams.get('id'),
		transactionId: url.searchParams.get('transaction_id'),
		idSesiToko: url.searchParams.get('id_sesi_toko'),
		direction: url.searchParams.get('direction'),
		search: url.searchParams.get('search'),
		metode: url.searchParams.get('metode')
	};

	try {
		const result = await getBukuKasListForBranch(
			platform,
			branch,
			filter,
			limit,
			cursor,
			cursorPagination
		);
		return json(result.isPage ? result.page : result.rows, {
			headers: {
				'Cache-Control': 'private, no-store',
				...(offlineCatat ? { 'X-Zpos-Offline-User': encodeURIComponent(session.userId) } : {})
			}
		});
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};

function ledgerWriteRows(payload: unknown, branch: BranchContext): Record<string, unknown>[] {
	const rows = Array.isArray(payload) ? payload : [payload];
	if (!rows.length) throw apiKitError(400, 'Payload baris kas tidak valid');
	for (const row of rows) {
		if (!row || typeof row !== 'object' || Array.isArray(row))
			throw apiKitError(400, 'Payload baris kas tidak valid');
		const record = row as Record<string, unknown>;
		// Old queues can omit identities, but a known conflict must not silently become a local write.
		for (const field of ['cabang_id', 'branch']) {
			if (field in record && record[field] !== undefined && record[field] !== branch)
				throw apiKitError(403, 'Branch tidak sesuai session', 'BRANCH_FORBIDDEN');
		}
	}
	return rows as Record<string, unknown>[];
}

export const POST: RequestHandler = async ({ request, platform, locals }) => {
	const branch = requireSessionBranch(locals);
	const session = locals.authSession!;
	requireAnyRole(session.role, ['kasir', 'pemilik']);

	const body = await parseBody<WriteBody>(request);
	if (!body?.payload) throw apiKitError(400, 'Payload tidak valid');
	if (body.branch !== undefined && body.branch !== branch)
		throw apiKitError(403, 'Branch tidak sesuai session', 'BRANCH_FORBIDDEN');

	const access = await requirePageAccessForBranch(platform, branch, session, 'catat');
	const rawRows = ledgerWriteRows(body.payload, branch);
	if (
		rawRows.some(
			(row) => 'expected_catat_user_id' in row && row.expected_catat_user_id !== session.userId
		)
	)
		apiKitError(403, 'Akun Catat berubah. Muat ulang sebelum menyimpan.');
	const scoped = rawRows.some((row) => 'queued_catat_user_id' in row);
	if (
		scoped &&
		(!access.offlineSummary ||
			rawRows.length !== 1 ||
			rawRows[0].queued_catat_user_id !== session.userId ||
			rawRows[0].sumber !== 'catat' ||
			typeof rawRows[0].id !== 'string' ||
			!rawRows[0].id.trim() ||
			typeof rawRows[0].id_sesi_toko !== 'string' ||
			!rawRows[0].id_sesi_toko.trim())
	)
		apiKitError(403, 'Catatan offline harus dikirim dari akun, cabang dan izin Catat yang sama.');
	const rows = payloadRows(rawRows, branch);

	try {
		return json(await insertBukuKasRowsForBranch(platform, branch, session, rows, scoped));
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};

export const PATCH: RequestHandler = async ({ request, platform, locals }) => {
	const branch = requireSessionBranch(locals);
	const session = locals.authSession!;
	requireAnyRole(session.role, ['pemilik']);

	const body = await parseBody<WriteBody>(request);
	if (!body?.payload || Array.isArray(body.payload) || !body.where?.id) {
		throw apiKitError(400, 'Payload / id tidak valid');
	}

	await requirePageAccessForBranch(platform, branch, session, 'catat');

	// A write remains scoped to the live session, never a model/body branch (including admin).
	if (body.branch !== undefined && body.branch !== branch)
		throw apiKitError(403, 'Branch tidak sesuai session', 'BRANCH_FORBIDDEN');
	ledgerWriteRows(body.payload, branch);
	const rowId = String(body.where.id);
	try {
		return json(
			await updateBukuKasRowForBranch(
				platform,
				branch,
				session,
				rowId,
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
	const transactionId = url.searchParams.get('transaction_id');
	if (!id && !transactionId) throw apiKitError(400, 'id atau transaction_id diperlukan');

	await requirePageAccessForBranch(platform, branch, session, 'catat');

	try {
		if (transactionId) {
			return json(
				await deleteBukuKasByTransactionForBranch(platform, branch, session, transactionId)
			);
		}
		return json(await deleteBukuKasRowForBranch(platform, branch, session, String(id)));
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};
