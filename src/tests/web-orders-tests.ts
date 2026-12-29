import assert from 'node:assert/strict';
import { notifyMenuChanged } from '../lib/server/webOrders/client';
import { outletForBranch } from '../lib/server/webOrders/mapping';
import { checkWebOrderAcceptance } from './helpers/webOrderAcceptChecks';
import { checkWebOrderProgressAndMenu } from './helpers/webOrderProgressChecks';
import { checkWebOrderEndpoints } from './helpers/webOrderEndpointChecks';
import { TOKEN, close, env, platform } from './helpers/webOrderFixture';

for (const branch of ['samarinda', 'berau', 'balikpapan'] as const) {
	let pending: Promise<unknown> | undefined;
	const calls: [string, RequestInit?][] = [];
	const send = async (url: string, init?: RequestInit) => {
		calls.push([url, init]);
		return new Response(null, { status: 204 });
	};
	notifyMenuChanged(undefined, branch, send);
	assert.equal(calls.length, 0);
	notifyMenuChanged(
		{
			...platform,
			context: {
				waitUntil: (task) => {
					pending = task;
				}
			}
		},
		branch,
		send
	);
	assert.ok(pending);
	await pending;
	assert.equal(calls.length, 1);
	const [url, init] = calls[0];
	assert.equal(url, env.WEB_ORDERS_URL + '/api/pos/menu?outlet=' + outletForBranch(branch));
	assert.equal(init?.method, 'POST');
	assert.equal(
		init?.redirect,
		'manual',
		'Sinyal menu harus menolak pengalihan di Cloudflare Workers'
	);
	assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + TOKEN);
	assert.equal(init?.body, undefined);
}

try {
	const webOrderAcceptanceState = await checkWebOrderAcceptance();
	const webOrderProgressAndMenuState = await checkWebOrderProgressAndMenu(webOrderAcceptanceState);
	await checkWebOrderEndpoints({ ...webOrderAcceptanceState, ...webOrderProgressAndMenuState });

	console.log('web-orders-tests: kontrak pesanan web lulus');
} finally {
	await close();
}
process.exit(0);
