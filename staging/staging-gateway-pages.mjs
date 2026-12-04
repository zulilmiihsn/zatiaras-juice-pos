// Keep the browser's origin intact; the gateway Worker owns routing, CSRF, and session cookies.
export default {
	fetch(request, env) {
		if (!env.STAGING_GATEWAY) return new Response(null, { status: 503 });
		return env.STAGING_GATEWAY.fetch(request);
	}
};
