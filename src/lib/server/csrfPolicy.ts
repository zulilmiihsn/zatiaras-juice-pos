import { randomBytes } from 'node:crypto';
import type { Cookies } from '@sveltejs/kit';
import { WEB_ORDER_NOTIFY_PATH, WEB_STOCK_PATH } from './apiAuthPolicy';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
export const CSRF_COOKIE = 'zatiaras_csrf';

export function newCsrfToken(): string {
	return randomBytes(32).toString('hex');
}

/** Single writer for the double-submit cookie: /api/csrf reuses it, session boundaries rotate it. */
export function setCsrfCookie(cookies: Cookies, token: string, secure: boolean): void {
	cookies.set(CSRF_COOKIE, token, {
		httpOnly: false,
		path: '/',
		sameSite: 'strict',
		secure,
		maxAge: 60 * 60 * 2
	});
}
const CSRF_EXEMPT_ROUTES = new Set(['/api/csrf', '/api/veriflogin', '/api/logout']);

export function reuseOrIssueCsrfToken(cookie: unknown, issue: () => string): string {
	// GET callers share a cookie jar; unconditional rotation invalidates another in-flight mutation.
	// Only reuse the canonical random-token shape, never malformed/empty legacy cookie values.
	return typeof cookie === 'string' && cookie.length === 64 && /^[a-f0-9]{64}$/.test(cookie)
		? cookie
		: issue();
}

export function isCsrfProtectedRequest(pathname: string, method: string): boolean {
	// This exact server-to-server signal rejects cookie authentication and requires a bearer.
	if (method === 'POST' && (pathname === WEB_ORDER_NOTIFY_PATH || pathname === WEB_STOCK_PATH))
		return false;
	return (
		pathname.startsWith('/api/') &&
		MUTATING_METHODS.has(method) &&
		!CSRF_EXEMPT_ROUTES.has(pathname)
	);
}
