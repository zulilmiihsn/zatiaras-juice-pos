import { checkQueueCheckout } from './helpers/antreanCheckoutChecks';
import { checkQueueTransitions } from './helpers/antreanTransitionChecks';
import { checkQueueRoutes } from './helpers/antreanRouteChecks';
import { checkQueueArchiveAndSchema } from './helpers/antreanArchiveChecks';
import { close } from './helpers/antreanFixture';

try {
	const queueCheckoutState = await checkQueueCheckout();
	await checkQueueTransitions();
	await checkQueueRoutes();
	await checkQueueArchiveAndSchema(queueCheckoutState);

	console.log('antrean-tests: kontrak Antrean lulus');
} finally {
	await close();
}
process.exit(0);
