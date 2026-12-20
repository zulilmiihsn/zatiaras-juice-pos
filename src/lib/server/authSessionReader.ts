import { getD1Database, normalizeBranch, type BranchId } from './branchResolver';
import { normalizeRole } from '../utils/roles';
import type { AuthSession } from './sessionStore';

export function parseSessionBranch(sessionId: string | undefined): BranchId | null {
	if (!sessionId) return null;
	const separator = sessionId.indexOf('.');
	if (separator <= 0) return null;
	try {
		return normalizeBranch(sessionId.slice(0, separator));
	} catch {
		return null;
	}
}

// Both HTTP hooks and the compiled upgrade entry must observe current profile authority.
export async function getAuthSession(
	platform: App.Platform | undefined,
	sessionId: string | undefined
): Promise<AuthSession | null> {
	const branch = parseSessionBranch(sessionId);
	if (!branch || !sessionId) return null;
	const row = await getD1Database(platform?.env, branch)
		.prepare(
			`SELECT s.id, s.cabang_id, s.user_id, p.username, p.role,
			s.created_at, s.expires_at, s.unlocked_pages, s.unlock_expires_at
			FROM auth_sessions s INNER JOIN profil p
				ON p.cabang_id = s.cabang_id AND p.id = s.user_id
			WHERE s.id = ? AND s.cabang_id = ? AND s.expires_at > ? LIMIT 1`
		)
		.bind(sessionId, branch, Date.now())
		.first<{
			id: string;
			cabang_id: BranchId;
			user_id: string;
			username: string;
			role: string;
			created_at: number;
			expires_at: number;
			unlocked_pages: string;
			unlock_expires_at: number;
		}>();
	if (!row) return null;
	const role = normalizeRole(row.role);
	if (!role) return null;
	// A logout recorded during D1 quota exhaustion must also block restored web access.
	const env = platform?.env;
	if (env?.BRANCH_ACCOUNT_MODE === 'backend' && env.REALTIME_HUB) {
		if (env.BRANCH_ACCOUNT_IDENTITY !== branch) return null;
		const hub = env.REALTIME_HUB;
		const response = await hub.get(hub.idFromName('cashier:' + branch)).fetch(
			new Request('https://cashier.internal/device/web-status', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ branch, sid: 'web:' + row.id }),
				signal: AbortSignal.timeout(3000)
			})
		);
		if (!response.ok) throw new Error('Status pencabutan sesi tidak tersedia');
		const status = (await response.json()) as { ok?: boolean; revoked?: boolean };
		if (status.ok !== true || status.revoked !== false) return null;
	}
	let unlockedPages: string[] = [];
	try {
		const parsed: unknown = JSON.parse(row.unlocked_pages || '[]');
		if (Array.isArray(parsed))
			unlockedPages = parsed.filter((item): item is string => typeof item === 'string');
	} catch {
		// Corrupt legacy unlock metadata grants no page access, but does not invent a role.
		unlockedPages = [];
	}
	return {
		id: row.id,
		branch: row.cabang_id,
		userId: row.user_id,
		username: row.username,
		role,
		createdAt: row.created_at,
		expiresAt: row.expires_at,
		unlockedPages,
		unlockExpiresAt: Number(row.unlock_expires_at || 0)
	};
}
