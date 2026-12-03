// Keep the browser's origin intact; the gateway Worker owns routing, CSRF, and session cookies.
export default {
	fetch(request, env) {
		// Staging retired this route; production still supports legacy tabs.
		if (env.STAGING_DISABLE_LEGACY_POS === 'yes') {
			const { pathname } = new URL(request.url);
			let path;
			try {
				path = decodeURI(pathname);
			} catch {
				return new Response(null, { status: 400 });
			}
			if (/^\/operasional(?:\/|$)/.test(path))
				return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
		}
		if (!env.STAGING_GATEWAY) return new Response(null, { status: 503 });
		return env.STAGING_GATEWAY.fetch(request);
	}
};
