import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from '../branchResolver';
import { auditDataChange, getRawDb, publish } from '../dataApiHelpers';
import { requestKioskStockPolicy } from '../kiosk/kioskStockPolicy';
import {
	loadStockPolicy,
	writeStockPolicy,
	StockPolicyConflictError,
	type StockPolicyWrite
} from './stockPolicy';

export async function hasStockFence(db: D1Database, branch: BranchContext) {
	return Boolean(
		await db
			.prepare('SELECT 1 FROM kiosk_shift_cutover WHERE cabang_id = ? LIMIT 1')
			.bind(branch)
			.first()
	);
}

export async function loadBranchStockPolicy(
	platform: App.Platform | undefined,
	branch: BranchContext
) {
	const db = getRawDb(platform, branch);
	if (await hasStockFence(db, branch))
		return (await requestKioskStockPolicy(platform, branch)).policy;
	return loadStockPolicy(db, branch);
}

export async function updateBranchStockPolicy(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: NonNullable<App.Locals['authSession']>,
	input: StockPolicyWrite
) {
	const db = getRawDb(platform, branch);
	const coordinated = await hasStockFence(db, branch);
	const result = coordinated
		? await requestKioskStockPolicy(platform, branch, input)
		: await writeStockPolicy(db, branch, input).catch(async (cause: unknown) => {
				// If cutover wins the race, its trigger blocks this write. Do not retry against another writer.
				if (await hasStockFence(db, branch))
					throw new StockPolicyConflictError(
						'Pengelola stok cabang berubah. Muat ulang lalu coba lagi.'
					);
				throw cause;
			});
	if (result.changed) {
		await Promise.all([
			publish(platform, branch, 'stock_policy', 'update', { key: branch }),
			auditDataChange(db, branch, session, 'stock_policy', 'update', branch, {
				mode: result.policy.mode,
				revision: result.policy.revision
			})
		]);
	}
	return result;
}
