import { json } from '@sveltejs/kit';
import { dev } from '$app/environment';
import type { RequestHandler } from './$types';
import {
	CASHIER_SESSION_COOKIE,
	getCashierScope,
	closeKioskSession
} from '$lib/server/kiosk/kioskSession';
import { deleteAuthSession, SESSION_COOKIE } from '$lib/server/sessionStore';
import { newCsrfToken, setCsrfCookie } from '$lib/server/csrfPolicy';
import { isD1DailyLimit } from '$lib/server/d1DailyLimit';

export const POST: RequestHandler = async ({ cookies, platform }) => {
	const sessionId = cookies.get(SESSION_COOKIE);
	const kiosk = getCashierScope(cookies);
	try {
		try {
			if (kiosk) {
				await closeKioskSession(platform, cookies, kiosk);
				const legacy = getCashierScope(cookies, true);
				if (legacy && legacy.sid !== kiosk.sid) await closeKioskSession(platform, cookies, legacy);
			}
		} finally {
			if (!kiosk || kiosk.pairedWebSession) await deleteAuthSession(platform, sessionId);
		}
	} catch (cause) {
		if (!isD1DailyLimit(cause)) throw cause;
		return json({ success: false, code: 'SESSION_REVOCATION_PENDING' }, { status: 503 });
	} finally {
		cookies.delete(SESSION_COOKIE, { path: '/' });
		cookies.delete(CASHIER_SESSION_COOKIE, { path: '/' });
		// Session boundary rotates the double-submit token in place (no cookie-less issuance race).
		setCsrfCookie(cookies, newCsrfToken(), !dev);
	}

	return json({ success: true });
};
