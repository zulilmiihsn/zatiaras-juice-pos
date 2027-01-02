import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import {
	isApiPathname,
	isPublicApiRequest,
	PUBLIC_API_ROUTES,
	requiresApiAuthSession
} from '../lib/server/apiAuthPolicy';
import { CSRF_COOKIE } from '../lib/server/csrfPolicy';
import { SESSION_COOKIE } from '../lib/server/sessionStore';
import { checkCashierCostAccess } from './helpers/cashierCostAccessChecks';

const EXPECTED_SECURITY_HEADERS = [
	['X-Frame-Options', 'DENY'],
	['X-Content-Type-Options', 'nosniff'],
	['Referrer-Policy', 'strict-origin-when-cross-origin'],
	['Permissions-Policy', 'camera=(), microphone=(), geolocation=()'],
	['Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload']
] as const;

const CSRF_TOKEN = 'a'.repeat(64);

await test('kasir reads operational data without costs or locked shift history', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 8, 25, 0) });
	await checkCashierCostAccess();
});

function collectApiServerFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
		a.name.localeCompare(b.name)
	)) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			collectApiServerFiles(full, out);
		} else if (entry.name === '+server.ts') {
			out.push(full);
		}
	}
	return out;
}

function fileToApiPathname(apiRoot: string, filePath: string): string {
	const rel = relative(apiRoot, filePath).replace(/\\/g, '/');
	const dir = rel.replace(/\/?\+server\.ts$/, '');
	return dir ? `/api/${dir}` : '/api';
}

function exportedHttpMethods(source: string): string[] {
	const methods = new Set<string>();
	for (const match of source.matchAll(
		/export\s+(?:async\s+function|const)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g
	)) {
		methods.add(match[1]);
	}
	return [...methods].sort();
}

function assertSecurityHeaders(response: Response): void {
	for (const [header, expected] of EXPECTED_SECURITY_HEADERS) {
		assert.equal(response.headers.get(header), expected, `Header ${header} wajib terpasang`);
	}
}

await test('isPublicApiRequest mengizinkan hanya pasangan (pathname, method) publik kanonik', () => {
	const allowedPairs: ReadonlyArray<readonly [string, string]> = [
		['/api/csrf', 'GET'],
		['/api/csrf', 'get'],
		['/api/veriflogin', 'POST'],
		['/api/logout', 'POST'],
		['/api/session', 'GET'],
		['/api/public/menu', 'GET'],
		['/api/public/web-orders/notify', 'POST'],
		['/api/public/web-orders/stock', 'POST'],
		['/api/upload', 'GET'],
		['/api/security-events', 'POST'],
		['/api/pos/kiosk', 'GET'],
		['/api/pos/kiosk', 'PATCH'],
		['/api/pos/kiosk', 'POST']
	];
	for (const [pathname, method] of allowedPairs) {
		assert.equal(isPublicApiRequest(pathname, method), true, `${method} ${pathname} harus publik`);
		assert.equal(
			requiresApiAuthSession(pathname, method),
			false,
			`${method} ${pathname} tidak boleh diblokir sesi di hook`
		);
	}

	const deniedPairs: ReadonlyArray<readonly [string, string]> = [
		// Metode terlarang pada endpoint publik
		['/api/csrf', 'POST'],
		['/api/csrf', 'DELETE'],
		['/api/veriflogin', 'GET'],
		['/api/veriflogin', 'DELETE'],
		['/api/logout', 'GET'],
		['/api/logout', 'DELETE'],
		['/api/session', 'POST'],
		['/api/session', 'DELETE'],
		['/api/public/menu', 'POST'],
		['/api/public/menu', 'PUT'],
		['/api/public/menu', 'DELETE'],
		['/api/public/web-orders/notify', 'GET'],
		['/api/public/web-orders/stock', 'GET'],
		['/api/public/web-orders/stock/', 'POST'],
		['/api/public/web-orders/notify', 'PUT'],
		['/api/public/web-orders/notify/', 'POST'],
		['/api/public/web-orders/notify/extra', 'POST'],
		['/api/upload', 'POST'],
		['/api/upload', 'DELETE'],
		['/api/upload', 'PUT'],
		['/api/upload', 'PATCH'],
		['/api/security-events', 'GET'],
		['/api/security-events', 'DELETE'],
		['/api/pos/kiosk', 'DELETE'],
		['/api/pos/kiosk', 'PUT'],
		// Endpoint terproteksi (termasuk yang dulu tidak masuk hardcoded list)
		['/api/cache-metrics', 'GET'],
		['/api/cache-metrics', 'POST'],
		['/api/realtime', 'GET'],
		['/api/aichat', 'POST'],
		['/api/gantikeamanan', 'POST'],
		['/api/buku-kas', 'GET'],
		['/api/buku-kas', 'POST'],
		['/api/pos/transaction', 'POST'],
		['/api/pos/quote', 'POST'],
		['/api/monitoring', 'GET'],
		['/api/archive', 'GET'],
		['/api/unknown-future-route', 'GET'],
		['/api', 'GET'],
		// Bypass prefix, trailing slash, path traversal, dan properti prototype
		['/api/csrf/foreign', 'GET'],
		['/api/csrf/', 'GET'],
		['/api/upload/', 'GET'],
		['/api/upload/extra', 'GET'],
		['/api/public/menu/secret', 'GET'],
		['/api/security-events/extra', 'POST'],
		['/api/upload/../buku-kas', 'GET'],
		['/api/veriflogin/foreign', 'POST'],
		['__proto__', 'GET'],
		['constructor', 'POST']
	];
	for (const [pathname, method] of deniedPairs) {
		assert.equal(
			isPublicApiRequest(pathname, method),
			false,
			`${method} ${pathname} wajib fail-closed`
		);
	}

	// Non-API route bukan target guard /api/*
	for (const pathname of ['/', '/login', '/pos', '/laporan', '/apiv2', '/api-docs']) {
		assert.equal(isApiPathname(pathname), false);
		assert.equal(requiresApiAuthSession(pathname, 'GET'), false);
	}
	assert.equal(isApiPathname('/api'), true);
	assert.equal(isApiPathname('/api/buku-kas'), true);
	assert.equal(requiresApiAuthSession('/api/buku-kas', 'GET'), true);
});

await test('seluruh rute di PUBLIC_API_ROUTES eksis di src/routes/api dan tidak ada rute anonim tak terdaftar', () => {
	const apiRoot = join(process.cwd(), 'src', 'routes', 'api');
	const files = collectApiServerFiles(apiRoot);
	assert.ok(files.length > 0, 'Harus menemukan file route API');

	const routeMap = new Map<string, { file: string; source: string; methods: string[] }>();
	for (const file of files) {
		const source = readFileSync(file, 'utf8');
		routeMap.set(fileToApiPathname(apiRoot, file), {
			file,
			source,
			methods: exportedHttpMethods(source)
		});
	}

	const seenPaths = new Set<string>();
	for (const entry of PUBLIC_API_ROUTES) {
		assert.equal(seenPaths.has(entry.pathname), false, `Duplikat allowlist: ${entry.pathname}`);
		seenPaths.add(entry.pathname);
		assert.doesNotMatch(
			entry.pathname,
			/\[.+\]/,
			`Allowlist publik dilarang memakai param dinamis`
		);
		assert.ok(entry.methods.length > 0, `Allowlist ${entry.pathname} wajib punya metode`);

		const route = routeMap.get(entry.pathname);
		assert.ok(route, `Rute publik ${entry.pathname} tidak ditemukan di src/routes/api`);
		for (const method of entry.methods) {
			assert.ok(
				route.methods.includes(method),
				`Rute publik ${entry.pathname} tidak mengekspor handler ${method}`
			);
		}
	}

	// Setiap rute API di luar allowlist publik wajib memiliki guard sesi di handler.
	const sessionGuardPattern =
		/\b(requireAuthSession|requireSessionBranch|notificationResponse)\b|locals\.authSession/;
	for (const [pathname, route] of routeMap.entries()) {
		if (seenPaths.has(pathname)) continue;
		assert.match(
			route.source,
			sessionGuardPattern,
			`Rute ${pathname} tidak terdaftar di PUBLIC_API_ROUTES dan tidak memanggil guard sesi`
		);
	}
});

await test('handle hooks.server fail-closed 401 untuk API terproteksi dan meloloskan API publik', async () => {
	const envHook = registerHooks({
		resolve(specifier, context, next) {
			if (specifier === '$app/environment') {
				return {
					url: 'data:text/javascript,export const building=false;export const dev=false;',
					shortCircuit: true
				};
			}
			return next(specifier, context);
		}
	});

	try {
		const { handle } = await import('../hooks.server');

		async function invokeHandle(options: {
			pathname: string;
			method: string;
			csrf?: boolean;
			sessionCookie?: string;
			platform?: App.Platform;
			headers?: Record<string, string>;
		}) {
			let resolveCalls = 0;
			const headers = new Headers(options.headers);
			const cookieMap = new Map<string, string>();
			if (options.csrf) {
				cookieMap.set(CSRF_COOKIE, CSRF_TOKEN);
				headers.set('x-csrf-token', CSRF_TOKEN);
			}
			if (options.sessionCookie) {
				cookieMap.set(SESSION_COOKIE, options.sessionCookie);
			}
			const url = new URL(`https://pos.zatiaras.test${options.pathname}`);
			const request = new Request(url, { method: options.method, headers });
			const event = {
				url,
				request,
				locals: { authSession: null } as App.Locals,
				platform: options.platform ?? ({ env: {} } as unknown as App.Platform),
				cookies: {
					get: (name: string) => cookieMap.get(name),
					set: (name: string, value: string) => {
						cookieMap.set(name, value);
					},
					delete: (name: string) => {
						cookieMap.delete(name);
					}
				}
			};
			const response = await handle({
				event: event as never,
				resolve: async () => {
					resolveCalls += 1;
					return new Response(JSON.stringify({ ok: true }), {
						status: 200,
						headers: { 'Content-Type': 'application/json' }
					});
				}
			});
			return { response, resolveCalls };
		}

		// API terproteksi tanpa sesi -> 401 UNAUTHORIZED + header keamanan, resolve tidak dipanggil.
		const blockedCases: ReadonlyArray<{ pathname: string; method: string; csrf?: boolean }> = [
			{ pathname: '/api/buku-kas', method: 'GET' },
			{ pathname: '/api/buku-kas', method: 'POST', csrf: true },
			{ pathname: '/api/aichat', method: 'POST', csrf: true },
			{ pathname: '/api/gantikeamanan', method: 'POST', csrf: true },
			{ pathname: '/api/upload', method: 'POST', csrf: true },
			{ pathname: '/api/upload', method: 'DELETE', csrf: true },
			{ pathname: '/api/public/menu', method: 'POST', csrf: true },
			{ pathname: '/api/security-events', method: 'GET' },
			{ pathname: '/api/pos/kiosk', method: 'DELETE', csrf: true },
			{ pathname: '/api/cache-metrics', method: 'GET' },
			{ pathname: '/api/cache-metrics', method: 'POST', csrf: true },
			{ pathname: '/api/realtime', method: 'GET' },
			{ pathname: '/api/monitoring', method: 'GET' },
			{ pathname: '/api/unlisted-new-endpoint', method: 'GET' }
		];

		for (const item of blockedCases) {
			const { response, resolveCalls } = await invokeHandle(item);
			assert.equal(resolveCalls, 0, `${item.method} ${item.pathname} tidak boleh tembus resolve`);
			assert.equal(response.status, 401, `${item.method} ${item.pathname} harus 401`);
			assertSecurityHeaders(response);
			assert.deepEqual(await response.json(), {
				success: false,
				code: 'UNAUTHORIZED',
				message: 'Sesi berakhir. Silakan login kembali'
			});
		}

		// Kontrak CSRF tetap berjalan lebih dulu untuk mutasi tanpa token CSRF.
		{
			const notify = await invokeHandle({
				pathname: '/api/public/web-orders/notify',
				method: 'POST'
			});
			assert.equal(notify.resolveCalls, 1);
			assert.equal(notify.response.status, 200);
		}
		{
			const { response, resolveCalls } = await invokeHandle({
				pathname: '/api/buku-kas',
				method: 'POST',
				csrf: false
			});
			assert.equal(resolveCalls, 0);
			assert.equal(response.status, 403);
			assertSecurityHeaders(response);
			assert.deepEqual(await response.json(), {
				success: false,
				code: 'CSRF_INVALID',
				message: 'Token keamanan tidak valid'
			});
		}

		// Kontrak D1 daily limit pada /api/pos/transaction tetap terpelihara sebelum guard sesi.
		{
			const quotaPlatform = {
				env: {
					DB_SAMARINDA_GROUP: {
						prepare() {
							return {
								bind() {
									return this;
								},
								async first() {
									throw new Error('D1_ERROR: daily read limit exceeded');
								}
							};
						}
					}
				}
			} as unknown as App.Platform;
			const { response, resolveCalls } = await invokeHandle({
				pathname: '/api/pos/transaction',
				method: 'POST',
				csrf: true,
				sessionCookie: 'samarinda.session-quota-test',
				platform: quotaPlatform
			});
			assert.equal(resolveCalls, 0);
			assert.equal(response.status, 503);
			assert.equal(response.headers.get('x-pos-defer'), 'd1-daily-limit');
			assertSecurityHeaders(response);
		}

		// Endpoint publik tanpa sesi -> tidak diblokir hook (resolve dipanggil + header keamanan terpasang).
		const allowedCases: ReadonlyArray<{
			pathname: string;
			method: string;
			csrf?: boolean;
			headers?: Record<string, string>;
		}> = [
			{ pathname: '/api/csrf', method: 'GET' },
			{ pathname: '/api/veriflogin', method: 'POST' },
			{ pathname: '/api/logout', method: 'POST' },
			{ pathname: '/api/session', method: 'GET' },
			{
				pathname: '/api/public/menu?outlet=juanda',
				method: 'GET',
				headers: { authorization: 'Bearer test-token' }
			},
			{ pathname: '/api/upload?key=produk/samarinda/test.webp', method: 'GET' },
			{ pathname: '/api/security-events', method: 'POST', csrf: true },
			{ pathname: '/api/pos/kiosk', method: 'GET' },
			{ pathname: '/api/pos/kiosk', method: 'PATCH', csrf: true },
			{ pathname: '/api/pos/kiosk', method: 'POST', csrf: true },
			{ pathname: '/login', method: 'GET' },
			{ pathname: '/pos', method: 'GET' }
		];

		for (const item of allowedCases) {
			const { response, resolveCalls } = await invokeHandle(item);
			assert.equal(resolveCalls, 1, `${item.method} ${item.pathname} harus lolos ke resolve`);
			assert.equal(response.status, 200, `${item.method} ${item.pathname} tidak boleh diblokir`);
			assertSecurityHeaders(response);
		}
	} finally {
		envHook.deregister();
	}
});
