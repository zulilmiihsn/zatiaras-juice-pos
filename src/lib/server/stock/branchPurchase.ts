import type { BranchContext } from '../branchResolver';
import { getRawDb } from '../dataApiHelpers';
import { executePurchase, type PurchaseInput, type PurchaseResult } from '../purchaseUseCase';
import { OWNER_KIOSK_PURCHASE } from '../kiosk/kioskPurchase';
import { requestKioskOwner } from '../kiosk/kioskOwnerClient';
import { hasKioskFence } from '../kiosk/kioskFence';

export async function executePurchaseForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: NonNullable<App.Locals['authSession']>,
	input: PurchaseInput
) {
	const db = getRawDb(platform, branch);
	if (!(await hasKioskFence(db, branch)))
		return executePurchase(db, branch, session, platform, input);
	const { userId, username, role } = session;
	return requestKioskOwner<PurchaseResult>(
		platform,
		branch,
		OWNER_KIOSK_PURCHASE,
		{ purchase: input, actor: { userId, username, role } },
		'Hasil kulakan belum terkonfirmasi. Ulangi permintaan yang sama.'
	);
}
