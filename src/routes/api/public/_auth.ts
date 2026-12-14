import { apiKitError } from '$lib/server/resourceRouteHelpers';
import { constantTimeEqual } from '$lib/server/secureCompare';
import { readWebOrdersToken } from '$lib/server/webOrders/client';

export function requireWebOrdersBearer(request: Request, platform: App.Platform | undefined) {
	const token = readWebOrdersToken(platform?.env);
	if (!token) throw apiKitError(503, 'Menu web belum tersambung');
	const sent = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
	if (!sent || !constantTimeEqual(sent, token)) throw apiKitError(401, 'Tidak diizinkan');
}
