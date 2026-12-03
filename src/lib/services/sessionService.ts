export type SessionPayload = {
	authenticated: boolean;
	user?: Record<string, unknown>;
	expiresAt?: number | string;
};

export function isSessionPayload(value: unknown): value is SessionPayload {
	if (typeof value !== 'object' || value === null || !('authenticated' in value)) return false;
	const candidate = value as Record<string, unknown>;
	if (typeof candidate.authenticated !== 'boolean') return false;
	if (!candidate.authenticated) return true;
	return (
		typeof candidate.user === 'object' &&
		candidate.user !== null &&
		!Array.isArray(candidate.user) &&
		Number.isFinite(Number(candidate.expiresAt))
	);
}

export async function getSession(options?: {
	cache?: RequestCache;
	timeoutMs?: number;
}): Promise<SessionPayload | null> {
	const response = await fetch('/api/session', {
		method: 'GET',
		credentials: 'include',
		signal: AbortSignal.timeout(options?.timeoutMs ?? 8000),
		...(options?.cache ? { cache: options.cache } : {})
	});

	if (!response.ok) {
		return null;
	}

	const payload: unknown = await response.json();
	return isSessionPayload(payload) ? payload : null;
}

export async function hydrateSessionRole(options?: {
	cache?: RequestCache;
	shouldApply?: () => boolean;
	acceptUser?: (user: Record<string, unknown>) => boolean;
}): Promise<SessionPayload | null> {
	try {
		const session = await getSession({ cache: options?.cache });
		if (
			(options?.shouldApply?.() ?? true) &&
			session?.authenticated &&
			session.user &&
			(options?.acceptUser?.(session.user) ?? true)
		) {
			const { setUserRole } = await import('$lib/stores/userRole.svelte');
			setUserRole(String(session.user.role || ''), session.user);
		}
		return session;
	} catch {
		// Best-effort role hydration; callers stay usable with existing session state.
		return null;
	}
}

export async function logoutSession(): Promise<boolean> {
	const response = await fetch('/api/logout', {
		method: 'POST',
		credentials: 'include'
	});
	return response.ok;
}
