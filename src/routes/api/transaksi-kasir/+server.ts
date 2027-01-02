import { json } from '@sveltejs/kit';
import { stripCashierCosts } from '$lib/server/cashierCostAccess';
import { requireSessionBranch, requireAnyRole } from '$lib/server/apiAuth';
import { decodeDataCursor, parseDataLimit } from '$lib/server/dataPagination';
import {
	apiKitError,
	httpErrorFromDomain,
	parseBody,
	type WriteBody
} from '$lib/server/resourceRouteHelpers';
import { requirePageAccessForBranch } from '$lib/server/pageAccess';
import {
	listTransaksiKasirForBranch,
	voidTransaksiKasirForBranch
} from '$lib/server/services/transaksiKasirService';
import type { RequestHandler } from './$types';

/**
 * /api/transaksi-kasir — Resource route controller untuk tabel `transaksi_kasir`.
 * Menangani HTTP auth, validasi request, dan delegasi ke transaksiKasirService.
 * Route tipis: auth + parse + respons; SQL di service via BranchContext.
 */
export const GET: RequestHandler = async ({ url, platform, locals }) => {
	const branch = requireSessionBranch(locals, url.searchParams.get('branch'));

	const limit = parseDataLimit(url.searchParams.get('limit'));
	const cursor = decodeDataCursor(url.searchParams.get('cursor'));
	const cursorPagination = url.searchParams.get('pagination') === 'cursor' || cursor !== null;

	const filter = {
		startTime: url.searchParams.get('start'),
		endTime: url.searchParams.get('end'),
		id: url.searchParams.get('id'),
		transactionId: url.searchParams.get('transaction_id'),
		bukuKasIds: url.searchParams.get('buku_kas_ids')?.split(',').filter(Boolean) || null
	};
	// Lookup per transaksi (cetak ulang struk) bebas; daftar rentang adalah data omzet
	// dashboard dan mengikuti kunci halaman beranda.
	if (!filter.transactionId && !filter.bukuKasIds?.length) {
		await requirePageAccessForBranch(platform, branch, locals.authSession!, 'beranda');
	}

	try {
		const result = await listTransaksiKasirForBranch(
			platform,
			branch,
			filter,
			limit,
			cursor,
			cursorPagination
		);
		const role = locals.authSession!.role;
		const headers = { 'Cache-Control': 'private, no-store' };
		if (!result.isPage)
			return json(
				result.rows.map((row) => stripCashierCosts(role, row)),
				{ headers }
			);
		return json(
			{ ...result.page, data: result.page.data.map((row) => stripCashierCosts(role, row)) },
			{ headers }
		);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};

export const POST: RequestHandler = async ({ request, locals }) => {
	requireSessionBranch(locals);
	const session = locals.authSession!;
	requireAnyRole(session.role, ['kasir', 'pemilik']);

	const body = await parseBody<WriteBody>(request);
	if (!body?.payload) throw apiKitError(400, 'Payload tidak valid');

	// Blokir: transaksi POS harus lewat /api/pos/transaction (yang juga maintain agregat harian).
	throw apiKitError(409, 'Transaksi POS harus lewat /api/pos/transaction');
};

export const DELETE: RequestHandler = async ({ url, platform, locals }) => {
	const branch = requireSessionBranch(locals);
	const session = locals.authSession!;
	requireAnyRole(session.role, ['pemilik']);

	const transactionId = url.searchParams.get('transaction_id');
	if (!transactionId) throw apiKitError(400, 'transaction_id diperlukan');

	try {
		const result = await voidTransaksiKasirForBranch(platform, branch, session, transactionId);
		return json(result);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};
