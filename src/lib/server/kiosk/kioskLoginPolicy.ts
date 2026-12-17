import { getD1Database, normalizeBranch, type BranchId } from '../branchResolver';
import { isD1DailyLimit } from '../d1DailyLimit';

export function includesKioskBranch(config: string | undefined, branch: BranchId): boolean {
	return config?.split(',').some((value) => value.trim() === branch) ?? false;
}

/**
 * Every registered branch uses the production coordinator once its worker/coordinator binding
 * is present. Backend workers are strictly pinned to their own BRANCH_ACCOUNT_IDENTITY.
 */
export function isCoordinatedBranch(
	env: App.Platform['env'] | undefined,
	branch: BranchId
): boolean {
	if (!env) return false;
	if (env.BRANCH_ACCOUNT_MODE === 'backend') {
		if (env.BRANCH_ACCOUNT_IDENTITY !== branch) return false;
		return env.BRANCH_CUTOVER_STATE !== 'paused' || env.BRANCH_OPERATIONAL_READY === 'yes';
	}
	return Boolean(env.REALTIME_HUB) || includesKioskBranch(env.KIOSK_PROJECTION_BRANCHES, branch);
}

/** A verified owner or cashier uses the coordinator for sales on any managed branch. */
export async function requiresCoordinatedCheckout(
	platform: App.Platform | undefined,
	user: unknown
): Promise<boolean> {
	if (
		!user ||
		typeof user !== 'object' ||
		!('role' in user) ||
		(user.role !== 'kasir' && user.role !== 'pemilik') ||
		!('branch' in user)
	)
		return false;
	let branch: BranchId;
	try {
		branch = normalizeBranch(user.branch);
	} catch {
		return false; // No authenticated branch to route.
	}
	if (!platform || !isCoordinatedBranch(platform.env, branch)) return false;
	try {
		return Boolean(
			await getD1Database(platform.env, branch)
				.prepare('SELECT 1 FROM kiosk_shift_cutover WHERE cabang_id = ? LIMIT 1')
				.bind(branch)
				.first()
		);
	} catch (cause) {
		// A mid-login quota failure must not send the cashier to a dead central POS.
		if (isD1DailyLimit(cause)) return true;
		throw cause;
	}
}
