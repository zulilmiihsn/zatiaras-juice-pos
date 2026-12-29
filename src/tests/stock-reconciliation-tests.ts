import { checkStockReconciliationService } from './helpers/stockReconciliationServiceChecks';
import { checkStockReconciliationRoutes } from './helpers/stockReconciliationRouteChecks';
import { close } from './helpers/stockReconciliationFixture';

try {
	await checkStockReconciliationService();
	await checkStockReconciliationRoutes();

	console.log(
		'stock-reconciliation-tests: snapshot, validation, atomic guards, ledgers, policy, routes passed'
	);
} finally {
	await close();
}
