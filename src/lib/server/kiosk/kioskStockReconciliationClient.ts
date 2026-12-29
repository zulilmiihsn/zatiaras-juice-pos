import type { BranchContext } from '../branchResolver';
import type { StockPolicyActor } from '../stock/stockPolicy';
import type { StockReconciliationJob } from '../stock/stockReconciliationModel';
import { requestKioskOwner } from './kioskOwnerClient';

export const OWNER_KIOSK_STOCK_RECONCILIATION = '/owner/stock-reconciliation';

export interface KioskStockReconciliationRequest {
	jobId: string;
	expectedPolicyRevision: number;
	actor: StockPolicyActor;
	now: string;
}

export function requestKioskStockReconciliation(
	platform: App.Platform | undefined,
	branch: BranchContext,
	input: KioskStockReconciliationRequest
) {
	return requestKioskOwner<StockReconciliationJob>(
		platform,
		branch,
		OWNER_KIOSK_STOCK_RECONCILIATION,
		input,
		'Koordinator belum dapat mengonfirmasi kebijakan stok. Muat ulang status sebelum mencoba lagi.'
	);
}
