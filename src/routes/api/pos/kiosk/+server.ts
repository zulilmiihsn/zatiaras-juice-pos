import { error, json, type Cookies } from '@sveltejs/kit';
import { httpErrorFromDomain } from '$lib/server/resourceRouteHelpers';
import { readJsonBody } from '$lib/server/requestBody';
import { acceptKioskSale } from '$lib/server/kiosk/kioskSale';
import { getCashierScope, readKioskSession } from '$lib/server/kiosk/kioskSession';
import { shouldRouteCentralLoginToKiosk } from '$lib/server/kiosk/kioskLoginPolicy';
import type { RequestHandler } from './$types';

const noStore = { 'Cache-Control': 'private, no-store' };

function requireKioskScope(cookies: Cookies) {
	const scope = getCashierScope(cookies);
	if (!scope) error(401, 'Silakan masuk kembali sebagai kasir.');
	return scope;
}

export const GET: RequestHandler = async ({ cookies, platform, locals, setHeaders }) => {
	setHeaders(noStore);
	const scope = getCashierScope(cookies);
	if (!scope) {
		// An expired cashier capability must not silently fall back to the fenced D1 checkout.
		if (await shouldRouteCentralLoginToKiosk(platform, locals.authSession))
			error(409, 'Izin kasir telah berakhir. Masuk kembali untuk melanjutkan penjualan.');
		error(401, 'Silakan masuk kembali sebagai kasir.');
	}
	const session = await readKioskSession(platform, cookies, scope).catch(() =>
		error(503, 'Status kasir sementara tidak dapat diperiksa.')
	);
	if (!session)
		error(
			scope.pairedWebSession ? 409 : 401,
			'Izin kasir telah berakhir. Masuk kembali untuk melanjutkan penjualan.'
		);
	return json({ ...session, pairedWebSession: scope.pairedWebSession });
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
