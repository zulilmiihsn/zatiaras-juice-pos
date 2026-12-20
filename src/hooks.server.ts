import type { Handle } from '@sveltejs/kit';
import { building, dev } from '$app/environment';
import { getAuthSession, SESSION_COOKIE } from '$lib/server/sessionStore';
import {
	bindWebCashier,
	getCashierScope,
	CASHIER_SESSION_COOKIE
} from '$lib/server/kiosk/kioskSession';
import { dailyLimitResponse, isD1DailyLimit } from '$lib/server/d1DailyLimit';
import { refreshSessionCookie } from '$lib/server/sessionRenewal';
import {
	branchFromObservation,
	recordErrorEvent,
	recordRequestMetric,
	shouldSampleRequestMetric
} from '$lib/server/observability';
import { CSRF_COOKIE, isCsrfProtectedRequest } from '$lib/server/csrfPolicy';
import { isApiPathname, isPublicApiRequest } from '$lib/server/apiAuthPolicy';
import { constantTimeEqual } from '$lib/server/secureCompare';

export function applySecurityHeaders(response: Response): Response {
	response.headers.set('X-Frame-Options', 'DENY');
	response.headers.set('X-Content-Type-Options', 'nosniff');
	response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
	response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
	response.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
	return response;
}

export const handle: Handle = async ({ event, resolve }) => {
	if (building) {
		return resolve(event);
	}
	if (event.url.pathname === '/offline') {
		return applySecurityHeaders(await resolve(event));
	}

	const startedAt = Date.now();
	const sessionId = event.cookies.get(SESSION_COOKIE);
	const cashier = event.url.pathname === '/api/pos/kiosk' ? getCashierScope(event.cookies) : null;
	try {
		// Public login and token issuance never consume the identity of the old cookie.
		const entry =
			(event.request.method === 'GET' && ['/login', '/api/csrf'].includes(event.url.pathname)) ||
			(event.request.method === 'POST' &&
				['/api/veriflogin', '/api/logout'].includes(event.url.pathname));
		// POS requests validate the cashier capability on the coordinator, not on D1.
		const cashierOnly = cashier && !cashier.pairedWebSession;
		event.locals.authSession =
			entry || cashierOnly ? null : await getAuthSession(event.platform, sessionId);
	} catch (error) {
		// Session lookup can exhaust D1 before checkout's route-level handler runs.
		if (
			event.request.method === 'POST' &&
			['/api/pos/transaction', '/api/pos/quote'].includes(event.url.pathname) &&
			isD1DailyLimit(error)
		)
			return applySecurityHeaders(dailyLimitResponse());
		if (!cashier?.pairedWebSession || !isD1DailyLimit(error)) throw error;
		// A quota outage can only use an existing binding, never create or renew it.
		event.locals.cashierQuotaFallback = true;
		event.locals.authSession = null;
	}
	if (event.locals.authSession) {
		event.locals.authSession = await refreshSessionCookie(
			event.platform,
			event.cookies,
			event.locals.authSession,
			!dev
		);
	}
	const observedBranch = branchFromObservation(
		event.platform,
		event.locals.authSession,
		event.url.searchParams.get('branch')
	);

	const isCsrfProtected = isCsrfProtectedRequest(event.url.pathname, event.request.method);

	if (isCsrfProtected) {
		const csrfCookie = event.cookies.get(CSRF_COOKIE);
		const csrfHeader = event.request.headers.get('x-csrf-token');

		if (!csrfCookie || !csrfHeader || !constantTimeEqual(csrfCookie, csrfHeader)) {
			return applySecurityHeaders(
				new Response(
					JSON.stringify({
						success: false,
						code: 'CSRF_INVALID',
						message: 'Token keamanan tidak valid'
					}),
					{
						status: 403,
						headers: {
							'Content-Type': 'application/json'
						}
					}
				)
			);
		}
	}

	if (cashier?.pairedWebSession && !event.locals.cashierQuotaFallback) {
		const web = event.locals.authSession;
		if (!web || web.branch !== cashier.branch || !['kasir', 'pemilik'].includes(web.role))
			return applySecurityHeaders(
				Response.json(
					{ message: 'Sesi web berakhir atau berubah.' },
					{ status: 401, headers: { 'Cache-Control': 'no-store' } }
				)
			);
		try {
			if (!(await bindWebCashier(event.platform, event.cookies, web)))
				return applySecurityHeaders(
					Response.json(
						{ message: 'Perangkat kasir tidak cocok.' },
						{ status: 409, headers: { 'Cache-Control': 'no-store' } }
					)
				);
			if (event.cookies.get(CASHIER_SESSION_COOKIE))
				event.cookies.delete(CASHIER_SESSION_COOKIE, { path: '/' });
		} catch {
			return applySecurityHeaders(
				Response.json(
					{ message: 'Koordinator kasir belum tersedia.' },
					{ status: 503, headers: { 'Cache-Control': 'no-store' } }
				)
			);
		}
	}
	const isProtectedApi =
		isApiPathname(event.url.pathname) &&
		!isPublicApiRequest(event.url.pathname, event.request.method);

	if (isProtectedApi && !event.locals.authSession) {
		return applySecurityHeaders(
			new Response(
				JSON.stringify({
					success: false,
					code: 'UNAUTHORIZED',
					message: 'Sesi berakhir. Silakan login kembali'
				}),
				{
					status: 401,
					headers: {
						'Content-Type': 'application/json'
					}
				}
			)
		);
	}

	let response: Response;
	try {
		response = await resolve(event);
	} catch (error) {
		await recordErrorEvent(event.platform, observedBranch, {
			source: `${event.request.method} ${event.url.pathname}`,
			error,
			session: event.locals.authSession,
			context: { path: event.url.pathname }
		});
		throw error;
	}

	applySecurityHeaders(response);

	if (event.url.pathname.startsWith('/api/')) {
		const durationMs = Date.now() - startedAt;
		const sampleRate = (event.platform?.env as Record<string, unknown> | undefined)
			?.REQUEST_METRICS_SAMPLE_RATE;
		if (
			shouldSampleRequestMetric({
				status: response.status,
				durationMs,
				sampleRate
			})
		) {
			const metric = recordRequestMetric(event.platform, observedBranch, {
				method: event.request.method,
				path: event.url.pathname,
				status: response.status,
				durationMs,
				dbMeta: response.headers.get('x-d1-meta'),
				session: event.locals.authSession
			});
			// Metrik tak boleh menambah latensi respons; runtime menunggunya sesudah respons terkirim.
			if (event.platform?.context) event.platform.context.waitUntil(metric);
			else await metric;
		}
	}

	return response;
};
