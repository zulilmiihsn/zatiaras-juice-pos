import { json, type Cookies } from '@sveltejs/kit';
import { apiKitError, httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import { readJsonBody } from '$lib/server/requestBody';
import { acceptKioskSale } from '$lib/server/kiosk/kioskSale';
import { changeCashierShift } from '$lib/server/kiosk/cashierShift';
import { getCashierScope, readKioskSession } from '$lib/server/kiosk/kioskSession';
import { requiresCoordinatedCheckout } from '$lib/server/kiosk/kioskLoginPolicy';
import type { RequestHandler } from './$types';

const noStore = { 'Cache-Control': 'private, no-store' };

function requireKioskScope(cookies: Cookies) {
	const scope = getCashierScope(cookies);
	if (!scope) apiKitError(401, 'Silakan masuk kembali sebagai kasir.');
	return scope;
}

export const GET: RequestHandler = async ({ url, cookies, platform, locals, setHeaders }) => {
	setHeaders(noStore);
	const scope = getCashierScope(cookies);
	if (!scope) {
		// An expired cashier capability must not silently fall back to the fenced D1 checkout.
		if (await requiresCoordinatedCheckout(platform, locals.authSession))
			apiKitError(409, 'Izin kasir telah berakhir. Masuk kembali untuk melanjutkan penjualan.');
		apiKitError(401, 'Silakan masuk kembali sebagai kasir.');
	}
	const statusOnly = url.searchParams.get('shift') === '1';
	const session = await readKioskSession(platform, cookies, scope, statusOnly).catch(() =>
		apiKitError(503, 'Status kasir sementara tidak dapat diperiksa.')
	);
	if (!session)
		apiKitError(
			scope.pairedWebSession ? 409 : 401,
			'Izin kasir telah berakhir. Masuk kembali untuk melanjutkan penjualan.'
		);
	if (statusOnly) {
		if (session.shiftStatus.state === 'unknown')
			apiKitError(503, 'Status kasir sementara tidak dapat diperiksa.');
		return json({
			source: 'kiosk',
			shift: session.shiftStatus,
			pinRequired: session.pinRequired,
			cashierIdentity: { branch: session.branch, userId: session.userId }
		});
	}
	return json({ ...session, pairedWebSession: scope.pairedWebSession });
};

export const PATCH: RequestHandler = async ({ request, cookies, platform, locals, setHeaders }) => {
	setHeaders(noStore);
	const scope = requireKioskScope(cookies);
	try {
		return json(
			await changeCashierShift(
				platform,
				cookies,
				scope,
				await readJsonBody(request, 4096),
				locals.authSession
			)
		);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};

export const POST: RequestHandler = async ({ request, cookies, platform, setHeaders }) => {
	setHeaders(noStore);
	const scope = requireKioskScope(cookies);
	try {
		const body = await readJsonBody(request, 64 * 1024);
		if (
			!body ||
			typeof body !== 'object' ||
			!('expectedBranch' in body) ||
			!('expectedUserId' in body) ||
			typeof body.expectedUserId !== 'string' ||
			!body.expectedUserId ||
			body.expectedUserId.length > 128 ||
			!('sale' in body)
		)
			apiKitError(400, 'Data penjualan atau identitas kasir tidak valid.');
		if (body.expectedBranch !== scope.branch) apiKitError(409, 'Cabang kasir sudah berubah.');
		const result = await acceptKioskSale(platform, cookies, scope, body.sale, body.expectedUserId);
		if (result.rejectedSaleId)
			return json(
				{ message: result.message },
				{ status: 409, headers: { 'X-Zpos-Rejected-Sale': result.rejectedSaleId } }
			);
		return json(result);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};
