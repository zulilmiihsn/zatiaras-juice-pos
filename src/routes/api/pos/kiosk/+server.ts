import { json, type Cookies } from '@sveltejs/kit';
import { apiKitError, httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import { readJsonBody } from '$lib/server/requestBody';
import { acceptKioskSale, lookupKioskEntry } from '$lib/server/kiosk/kioskSale';
import { deviceProduction } from '$lib/server/orderQueue/productionService';
import { changeCashierShift } from '$lib/server/kiosk/cashierShift';
import { getCashierScope, readKioskSession } from '$lib/server/kiosk/kioskSession';
import { requiresCoordinatedCheckout } from '$lib/server/kiosk/kioskLoginPolicy';
import { getAuthSession, SESSION_COOKIE } from '$lib/server/sessionStore';
import { isD1DailyLimit } from '$lib/server/d1DailyLimit';
import type { RequestHandler } from './$types';

const noStore = { 'Cache-Control': 'private, no-store' };

function requireKioskScope(cookies: Cookies, quotaFallback?: boolean) {
	const scope = getCashierScope(cookies, quotaFallback);
	if (!scope) apiKitError(401, 'Silakan masuk kembali sebagai kasir.');
	return scope;
}

export const GET: RequestHandler = async ({ url, cookies, platform, locals, setHeaders }) => {
	setHeaders(noStore);
	const scope = getCashierScope(cookies, locals?.cashierQuotaFallback);
	if (!scope) {
		// An expired cashier capability must not silently fall back to the fenced D1 checkout.
		if (await requiresCoordinatedCheckout(platform, locals.authSession))
			apiKitError(
				409,
				'Perangkat belum terhubung ke akun ini. Masuk kembali untuk menghubungkannya.'
			);
		apiKitError(401, 'Silakan masuk kembali sebagai kasir.');
	}
	if (url.searchParams.get('production') === '1') {
		try {
			return json({ ok: true, data: await deviceProduction(platform, cookies, scope, url) });
		} catch (error) {
			httpErrorFromDomain(error);
		}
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

export const PATCH: RequestHandler = async ({
	url,
	request,
	cookies,
	platform,
	locals,
	setHeaders
}) => {
	setHeaders(noStore);
	const scope = requireKioskScope(cookies, locals?.cashierQuotaFallback);
	try {
		const body = await readJsonBody(request, 4096);
		if (url?.searchParams.get('production') === '1')
			return json({ ok: true, data: await deviceProduction(platform, cookies, scope, url, body) });
		let webSession = locals.authSession;
		// The hook deliberately skips D1 for kiosk requests. Only an already paired
		// shift request without an explicit PIN can reuse a verified web session.
		if (
			!webSession &&
			scope.pairedWebSession &&
			body &&
			typeof body === 'object' &&
			!Array.isArray(body) &&
			'expectedBranch' in body &&
			body.expectedBranch === scope.branch &&
			!('pin' in body)
		) {
			webSession = await getAuthSession(platform, cookies.get(SESSION_COOKIE)).catch((cause) => {
				// Leave the coordinator's existing PIN policy in charge when D1 is capped.
				if (isD1DailyLimit(cause)) return null;
				throw cause;
			});
		}
		return json(await changeCashierShift(platform, cookies, scope, body, webSession));
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};

export const POST: RequestHandler = async ({ request, cookies, platform, locals, setHeaders }) => {
	setHeaders(noStore);
	const scope = requireKioskScope(cookies, locals?.cashierQuotaFallback);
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
			!('sale' in body || 'lookup' in body)
		)
			apiKitError(400, 'Data penjualan atau identitas kasir tidak valid.');
		if (body.expectedBranch !== scope.branch) apiKitError(409, 'Cabang kasir sudah berubah.');
		if ('lookup' in body)
			return json(
				await lookupKioskEntry(platform, cookies, scope, body.lookup, body.expectedUserId)
			);
		if (!('sale' in body)) apiKitError(400, 'Data penjualan tidak valid.');
		const result = await acceptKioskSale(
			platform,
			cookies,
			scope,
			body.sale,
			body.expectedUserId,
			'prepared' in body && body.prepared === true,
			'offlineLedger' in body && body.offlineLedger === true
		);
		if ('rejectedSaleId' in result && result.rejectedSaleId)
			return json(
				{ message: result.message },
				{ status: 409, headers: { 'X-Zpos-Rejected-Sale': result.rejectedSaleId } }
			);
		return json(result);
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};
