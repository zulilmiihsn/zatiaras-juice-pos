import { error as kitError } from '@sveltejs/kit';
import { branchContext, normalizeBranch, type BranchContext } from '$lib/server/branchResolver';
import { DomainError } from '$lib/server/domainError';

type AppLocals = App.Locals;

export function requireAuthSession(locals: AppLocals) {
	const session = locals.authSession;
	if (!session) {
		throw kitError(401, { message: 'Login diperlukan', code: 'UNAUTHORIZED' });
	}
	return session;
}

export function requireSessionBranch(locals: AppLocals, requestedBranch?: unknown): BranchContext {
	const session = requireAuthSession(locals);
	let sessionBranch;
	let requested;
	try {
		sessionBranch = normalizeBranch(session.branch);
		requested = requestedBranch ? normalizeBranch(requestedBranch) : sessionBranch;
	} catch (cause) {
		if (cause instanceof DomainError) {
			throw kitError(cause.status, { message: cause.message, code: cause.code });
		}
		throw cause;
	}

	if (requested !== sessionBranch && session.role !== 'admin') {
		throw kitError(403, { message: 'Branch tidak sesuai session', code: 'BRANCH_FORBIDDEN' });
	}

	return branchContext(requested);
}

export function requireAnyRole(role: string, allowed: string[]) {
	if (role === 'admin' || allowed.includes(role)) return;
	throw kitError(403, { message: 'Role tidak memiliki akses', code: 'FORBIDDEN' });
}

export function requireExactRole(role: string, allowed: readonly string[]): void {
	if (!allowed.includes(role)) {
		throw kitError(403, { message: 'Role tidak memiliki akses', code: 'FORBIDDEN' });
	}
}
