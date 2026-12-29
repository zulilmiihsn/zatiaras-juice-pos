/**
 * Kebijakan autentikasi boundary HTTP untuk seluruh rute `/api/*`.
 * Bebas dari SvelteKit agar bisa diuji murni: seluruh rute di luar daftar publik
 * exact `(pathname, method)` ditolak fail-closed 401 di `hooks.server.ts`.
 */

export interface PublicApiRouteSpec {
	readonly pathname: string;
	readonly methods: readonly string[];
	readonly reason: string;
}

export const WEB_STOCK_PATH = '/api/public/web-orders/stock';
export const WEB_ORDER_NOTIFY_PATH = '/api/public/web-orders/notify';

/**
 * Daftar kanonik endpoint `/api/*` yang memang boleh diakses tanpa `event.locals.authSession`.
 * Seluruh `/api/*` lain (atau metode lain pada path yang sama) fail-closed 401 di hook server.
 */
export const PUBLIC_API_ROUTES: readonly PublicApiRouteSpec[] = Object.freeze([
	{
		pathname: '/api/csrf',
		methods: Object.freeze(['GET']),
		reason: 'Penerbitan token double-submit CSRF sebelum login'
	},
	{
		pathname: '/api/veriflogin',
		methods: Object.freeze(['POST']),
		reason: 'Autentikasi login untuk membuat sesi'
	},
	{
		pathname: '/api/logout',
		methods: Object.freeze(['POST']),
		reason: 'Pembersihan cookie sesi dan rotasi CSRF meski sesi sudah berakhir'
	},
	{
		pathname: '/api/session',
		methods: Object.freeze(['GET']),
		reason: 'Pemeriksaan status autentikasi klien (mengembalikan authenticated: false)'
	},
	{
		pathname: '/api/public/menu',
		methods: Object.freeze(['GET']),
		reason: 'Menu baca-saja pesanan web dengan autentikasi Bearer WEB_ORDERS_TOKEN di handler'
	},
	{
		pathname: WEB_STOCK_PATH,
		methods: Object.freeze(['POST']),
		reason: 'Pemeriksaan stok antarserver dengan Bearer WEB_ORDERS_TOKEN tanpa sesi browser'
	},
	{
		pathname: WEB_ORDER_NOTIFY_PATH,
		methods: Object.freeze(['POST']),
		reason:
			'Sinyal perubahan antrean antarserver dengan Bearer WEB_ORDERS_TOKEN, tanpa kredensial browser'
	},
	{
		pathname: '/api/upload',
		methods: Object.freeze(['GET']),
		reason: 'Akses gambar produk publik dari R2 (POST/DELETE tetap wajib sesi pemilik/admin)'
	},
	{
		pathname: '/api/security-events',
		methods: Object.freeze(['POST']),
		reason:
			'Telemetri keamanan pra-login (login_failed, unauthorized_access, client_error); GET wajib sesi'
	},
	{
		pathname: '/api/pos/kiosk',
		methods: Object.freeze(['GET', 'PATCH', 'POST']),
		reason:
			'Sesi web dan perangkat diverifikasi untuk Kasir. Saat kuota D1 habis, koordinator hanya menerima akses sah yang sudah terikat.'
	}
]);

const PUBLIC_API_METHOD_MAP: ReadonlyMap<string, ReadonlySet<string>> = new Map(
	PUBLIC_API_ROUTES.map((entry) => [
		entry.pathname,
		new Set(entry.methods.map((method) => method.toUpperCase()))
	])
);

export function isApiPathname(pathname: string): boolean {
	return pathname === '/api' || pathname.startsWith('/api/');
}

export function isPublicApiRequest(pathname: string, method: string): boolean {
	const allowedMethods = PUBLIC_API_METHOD_MAP.get(pathname);
	if (!allowedMethods) return false;
	return allowedMethods.has(method.trim().toUpperCase());
}

export function requiresApiAuthSession(pathname: string, method: string): boolean {
	return isApiPathname(pathname) && !isPublicApiRequest(pathname, method);
}
