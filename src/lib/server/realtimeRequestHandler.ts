import { getAuthSession } from './authSessionReader';
import { requireSessionBranch } from './apiAuth';
import type { BranchContext } from './branchResolver';
import { cutoverMaintenanceResponse, isLegacyCutoverPaused } from './cutoverMaintenance';
import { defaultErrorCodeForStatus, type ApprovedErrorCode } from './domainError';

function realtimeJson(message: string, status: number, code: ApprovedErrorCode): Response {
	return new Response(JSON.stringify({ success: false, code, message, error: message }), {
		status,
		headers: { 'Content-Type': 'application/json' }
	});
}

function sessionCookie(request: Request): string | undefined {
	for (const part of (request.headers.get('cookie') || '').split(';')) {
		const cookie = part.trim();
		if (!cookie.startsWith('zatiaras_sid=')) continue;
		try {
			return decodeURIComponent(cookie.slice('zatiaras_sid='.length));
		} catch {
			// Malformed credentials fail closed; never echo cookie bytes to logs or responses.
			return undefined;
		}
	}
	return undefined;
}

export async function connectRealtimeForBranch(
	request: Request,
	env: App.Platform['env'] | undefined,
	branch: BranchContext,
	session?: { id: string; expiresAt: number } | null
): Promise<Response> {
	const url = new URL(request.url);
	// Browsers always send Origin on WebSocket handshakes; reject foreign pages on both worker and route paths.
	const origin = request.headers.get('origin');
	if (origin !== null && origin !== url.origin) {
		return realtimeJson('Origin tidak diizinkan', 403, 'FORBIDDEN');
	}
	const hub = env?.REALTIME_HUB;
	if (!hub) {
		return realtimeJson(
			'Realtime Durable Object binding tidak tersedia',
			503,
			'SERVICE_UNAVAILABLE'
		);
	}
	const target = new URL(request.url);
	target.pathname = '/connect';
	target.search = '';
	const headers = new Headers(request.headers);
	headers.delete('x-realtime-session-id');
	headers.delete('x-realtime-expires-at');
	if (session?.id) headers.set('x-realtime-session-id', session.id);
	if (session?.expiresAt) headers.set('x-realtime-expires-at', String(session.expiresAt));
	return hub
		.get(hub.idFromName(branch))
		.fetch(new Request(target, { method: request.method, headers }));
}

// WebSocket responses must bypass SvelteKit's response conversion, not its canonical authority.
export async function handleRealtimeRequest(
	request: Request,
	env: App.Platform['env'] | undefined
): Promise<Response | null> {
	// The compiled Pages wrapper calls this before dispatching to SvelteKit or the realtime DO.
	if (isLegacyCutoverPaused(env?.LEGACY_CUTOVER_STATE)) return cutoverMaintenanceResponse();
	const url = new URL(request.url);
	if (url.pathname !== '/api/realtime') return null;
	if (request.method !== 'GET') {
		return realtimeJson('Metode tidak diizinkan', 405, defaultErrorCodeForStatus(405));
	}
	const origin = request.headers.get('origin');
	if (origin !== null && origin !== url.origin) {
		return realtimeJson('Origin tidak diizinkan', 403, 'FORBIDDEN');
	}
	try {
		const session = await getAuthSession({ env } as App.Platform, sessionCookie(request));
		const branch = requireSessionBranch(
			{ authSession: session } as App.Locals,
			url.searchParams.get('branch')
		);
		return await connectRealtimeForBranch(request, env, branch, session);
	} catch (error) {
		if (
			error &&
			typeof error === 'object' &&
			'status' in error &&
			[400, 401, 403].includes(Number(error.status))
		) {
			const status = Number(error.status);
			return realtimeJson(
				status === 400
					? 'Branch tidak valid'
					: status === 401
						? 'Login diperlukan'
						: 'Branch tidak sesuai session',
				status,
				status === 400 ? 'INVALID_BRANCH' : status === 401 ? 'UNAUTHORIZED' : 'BRANCH_FORBIDDEN'
			);
		}
		return realtimeJson('Session atau binding realtime gagal', 503, 'SERVICE_UNAVAILABLE');
	}
}
