import type { RequestHandler } from '@sveltejs/kit';
import { bodyErrorResponse, readJsonBody, RequestBodyError } from '$lib/server/requestBody';
import { dev } from '$app/environment';
import {
	CASHIER_SESSION_COOKIE,
	bindWebCashier,
	openKioskSession,
	readKioskSession
} from '$lib/server/kiosk/kioskSession';
import { enrollVerifiedKioskDevice } from '$lib/server/kiosk/enrollCashierDevice';
import {
	isCoordinatedBranch,
	requiresCoordinatedCheckout
} from '$lib/server/kiosk/kioskLoginPolicy';
import { attemptLogin } from '$lib/server/services/authService';
import { newCsrfToken, setCsrfCookie } from '$lib/server/csrfPolicy';
import { SESSION_COOKIE, sessionCookieOptions } from '$lib/server/sessionStore';

/**
 * Login username+password.
 * Route hanya parsing body, set cookie sesi, dan Response.
 * Seluruh kebijakan (rate-limit, enumeration, role, audit) di authService.
 * Route tipis: DB di service via BranchContext.
 */
export const POST: RequestHandler = async ({ request, getClientAddress, cookies, platform }) => {
	const clientIp = getClientAddress();
	let body: unknown;
	try {
		body = await readJsonBody(request);
	} catch (cause) {
		if (cause instanceof RequestBodyError) return bodyErrorResponse(cause);
		throw cause;
	}
	const result = await attemptLogin(platform, body, clientIp);
	const verified = result.verifiedKioskProfile;
	if (result.sessionId && verified && isCoordinatedBranch(platform?.env, verified.branch)) {
		const key = `zatiaras_kiosk_${verified.branch}`;
		try {
			const token = await enrollVerifiedKioskDevice(
				platform,
				verified.branch,
				verified.profile,
				cookies.get(key)
			);
			cookies.set(key, token, {
				path: '/',
				httpOnly: true,
				secure: !dev,
				sameSite: 'strict',
				maxAge: 48 * 60 * 60
			});
		} catch {
			// Coordinator enrollment is best effort; a healthy central login must still succeed.
			console.warn('[kiosk] Persiapan perangkat belum berhasil', verified.branch);
		}
	}

	const kioskRequested =
		Boolean(result.sessionId) && (await requiresCoordinatedCheckout(platform, result.body.user));
	if (result.headers?.['x-kiosk-login'] === 'd1-daily-limit' || kioskRequested) {
		try {
			if (kioskRequested && verified && result.sessionId && result.sessionExpiresAt) {
				const web = {
					id: result.sessionId,
					branch: verified.branch,
					userId: verified.profile.userId,
					role: verified.profile.role,
					expiresAt: result.sessionExpiresAt
				};
				// The verified D1 session retains ordinary cashier permissions. The companion
				// capability is only used by the coordinator routes for checkout and shift.
				const kiosk = (await bindWebCashier(platform, cookies, web))
					? await readKioskSession(platform, cookies, { branch: web.branch, sid: 'web:' + web.id })
					: null;
				if (
					kiosk?.userId === web.userId &&
					(kiosk.shiftStatus.state === 'closed' || kiosk.shiftStatus.state === 'open')
				) {
					setCsrfCookie(cookies, newCsrfToken(), !dev);
					cookies.set(
						SESSION_COOKIE,
						web.id,
						sessionCookieOptions(!dev, web.expiresAt - Date.now())
					);
					cookies.delete(CASHIER_SESSION_COOKIE, { path: '/' });
					return Response.json(
						{ ...result.body, cashierPos: true },
						{ headers: { 'Cache-Control': 'no-store' } }
					);
				}
			} else if (!kioskRequested) {
				const session = await openKioskSession(platform, cookies, body);
				if (session) {
					const cashierCookie = sessionCookieOptions(!dev, session.expiresAt - Date.now());
					setCsrfCookie(cookies, newCsrfToken(), !dev);
					cookies.delete(CASHIER_SESSION_COOKIE, { path: '/' });
					cookies.set(SESSION_COOKIE, session.id, cashierCookie);
					return Response.json(
						{ success: true, scope: 'operasional' },
						{ headers: { 'Cache-Control': 'no-store' } }
					);
				}
			}
		} catch (cause) {
			// Coordinator unavailability must not crash D1 daily-limit / kiosk fallback with 500.
			console.warn(
				'[kiosk] Sesi kios sementara tidak tersedia:',
				cause instanceof Error ? cause.message : String(cause)
			);
		}
	}

	if (kioskRequested && verified?.profile.role !== 'pemilik')
		return Response.json(
			{
				success: false,
				code: 'SERVICE_UNAVAILABLE',
				message: 'Mode cadangan belum siap. Coba masuk lagi saat database tersedia.'
			},
			{ status: 409, headers: { 'Cache-Control': 'no-store' } }
		);

	if (result.sessionId) {
		cookies.delete(CASHIER_SESSION_COOKIE, { path: '/' });
		cookies.set(SESSION_COOKIE, result.sessionId, sessionCookieOptions(!dev));
		// A new session must not inherit a token minted for the previous user on this device.
		// Issue the fresh token here (not delete) so concurrent first /api/csrf calls all reuse it.
		setCsrfCookie(cookies, newCsrfToken(), !dev);
	}

	const headers = new Headers(result.headers);
	headers.set('Content-Type', 'application/json');
	// An owner can still open the dashboard if checkout is unavailable; POS fails closed.
	const bodyWithCheckoutPolicy =
		kioskRequested && result.sessionId ? { ...result.body, cashierPos: true } : result.body;
	return new Response(JSON.stringify(bodyWithCheckoutPolicy), {
		status: result.status,
		headers
	});
};
