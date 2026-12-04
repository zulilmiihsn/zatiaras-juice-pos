import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from '../branchResolver';

export async function hasKioskFence(db: D1Database, branch: BranchContext) {
	return Boolean(
		await db
			.prepare('SELECT 1 FROM kiosk_shift_cutover WHERE cabang_id = ? LIMIT 1')
			.bind(branch)
			.first()
	);
}
