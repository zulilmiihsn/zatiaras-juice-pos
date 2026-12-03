import { error, json, type Cookies } from '@sveltejs/kit';
import { httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import { readJsonBody } from '$lib/server/requestBody';
import { acceptKioskSale } from '$lib/server/kiosk/kioskSale';
import { changeCashierShift } from '$lib/server/kiosk/cashierShift';
import { parseKioskSession, readKioskSession } from '$lib/server/kiosk/kioskSession';
import { SESSION_COOKIE } from '$lib/server/sessionStore';
import type { RequestHandler } from './$types';

const noStore = { 'Cache-Control': 'private, no-store' };

function requireKioskScope(cookies: Cookies) {
	const scope = parseKioskSession(cookies.get(SESSION_COOKIE));
	if (!scope) error(401, 'Silakan masuk kembali sebagai kasir.');
	return scope;
}

export const GET: RequestHandler = async ({ cookies, platform, setHeaders }) => {
	setHeaders(noStore);
	const scope = requireKioskScope(cookies);
	const session = await readKioskSession(platform, cookies, scope).catch(() =>
		error(503, 'Status kasir sementara tidak dapat diperiksa.')
	);
	if (!session) error(401, 'Sesi kasir telah berakhir.');
	return json(session);
};

export const PATCH: RequestHandler = async ({ request, cookies, platform, setHeaders }) => {
	setHeaders(noStore);
	const scope = requireKioskScope(cookies);
	try {
		return json(
			await changeCashierShift(platform, cookies, scope, await readJsonBody(request, 4096))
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
			error(400, 'Data penjualan atau identitas kasir tidak valid.');
		if (body.expectedBranch !== scope.branch) error(409, 'Cabang kasir sudah berubah.');
		return json(await acceptKioskSale(platform, cookies, scope, body.sale, body.expectedUserId));
	} catch (cause) {
		httpErrorFromDomain(cause);
	}
};
