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

export const POST: RequestHandler = async ({ cookies, platform }) => {
	const sessionId = cookies.get(SESSION_COOKIE);
	const kiosk = getCashierScope(cookies);
	if (kiosk) await closeKioskSession(platform, cookies, kiosk);
	if (!kiosk || kiosk.pairedWebSession) await deleteAuthSession(platform, sessionId);

	cookies.delete(SESSION_COOKIE, { path: '/' });
	cookies.delete(CASHIER_SESSION_COOKIE, { path: '/' });
	// Session boundary rotates the double-submit token in place (no cookie-less issuance race).
	setCsrfCookie(cookies, newCsrfToken(), !dev);

	return json({ success: true });
};
