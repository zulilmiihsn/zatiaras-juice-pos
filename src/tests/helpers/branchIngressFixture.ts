import assert from 'node:assert/strict';
import { acceptBranchRelay, createBranchIngress } from '../../lib/server/branchIngress';
import { PAUSED_CONNECTION_PATH, probePausedGateway } from '../../lib/server/branchGateway';
import type { BranchId } from '../../lib/server/branchResolver';

export const BRANCH_TEST_ORIGIN = 'https://kasir.example.test';
export const BRANCH_ROUTE_SECRET = 'r'.repeat(32);
export const BRANCH_SESSION_COOKIE = 'zatiaras_sid';
export const BRANCH_BACKENDS = new Map<BranchId, { origin: string; secret: string }>([
	['samarinda', { origin: 'https://samarinda.example.test', secret: 's'.repeat(32) }],
	['balikpapan', { origin: 'https://balikpapan.example.test', secret: 'a'.repeat(32) }],
	['berau', { origin: 'https://berau.example.test', secret: 'b'.repeat(32) }]
]);

export const replyNoContent = () => new Response(null, { status: 204 });

export const branchLoginRequest = (branch: string) =>
	new Request(`${BRANCH_TEST_ORIGIN}/api/veriflogin`, {
		method: 'POST',
		headers: {
			origin: BRANCH_TEST_ORIGIN,
			'content-type': 'application/json',
			'x-zatiaras-relay-key': 'spoofed',
			'cf-connecting-ip': '192.0.2.1',
			'x-zatiaras-relay-client-ip': '192.0.2.100'
		},
		body: JSON.stringify({ branch, username: 'kasir', password: 'uji' })
	});

export function createBranchIngressFixture(paused = false) {
	const called: string[] = [];
	const outages = new Set<BranchId>();
	const handle = createBranchIngress({
		origin: BRANCH_TEST_ORIGIN,
		backends: BRANCH_BACKENDS,
		routeSecret: BRANCH_ROUTE_SECRET,
		paused,
		sessionCookie: BRANCH_SESSION_COOKIE,
		servePublic: async () => replyNoContent(),
		forward: async (request) => {
			const url = new URL(request.url);
			const entry = [...BRANCH_BACKENDS].find(([, backend]) => backend.origin === url.origin);
			assert.ok(entry);
			const [branch, backend] = entry;
			called.push(branch);
			assert.equal(request.redirect, 'manual');
			const internal = acceptBranchRelay(request, {
				branch,
				secret: backend.secret,
				publicOrigin: BRANCH_TEST_ORIGIN
			});
			assert.ok(internal);
			assert.equal(internal.headers.get('x-zatiaras-relay-key'), null);
			assert.equal(internal.headers.get('x-zatiaras-relay-branch'), null);
			assert.equal(new URL(internal.url).origin, BRANCH_TEST_ORIGIN);
			if (url.pathname === '/api/upload' && request.method === 'GET') {
				assert.equal(internal.headers.get('cookie'), null);
				assert.equal(internal.headers.get('authorization'), null);
			}
			if (url.pathname === '/api/public/menu' && request.method === 'GET') {
				assert.equal(internal.headers.get('cookie'), null);
				assert.equal(internal.headers.get('authorization'), 'Bearer fixture-menu');
				assert.equal(internal.headers.get('x-zpos-web-intake-proof'), null);
			}
			if (url.pathname === '/api/public/web-orders/stock') {
				assert.equal(internal.headers.get('cookie'), null);
				assert.equal(internal.headers.get('authorization'), 'Bearer fixture-stock');
				const body = (await internal.clone().json()) as { items: unknown; held: unknown[][] };
				assert.deepEqual(body.items, [{ productId: 'p', qty: 2 }]);
				assert.equal(body.held.flat().length, 2000);
			}
			if (url.pathname === '/api/public/web-orders/notify') {
				assert.equal(internal.method, 'POST');
				assert.equal(internal.headers.get('cookie'), null);
				assert.equal(internal.headers.get('authorization'), 'Bearer fixture-notify');
				assert.equal(internal.headers.get('origin'), null);
			}
			if (outages.has(branch)) throw new Error('Backend offline');
			if (url.pathname === '/api/veriflogin') {
				assert.equal(internal.headers.get('origin'), BRANCH_TEST_ORIGIN);
				assert.equal(internal.headers.get('cf-connecting-ip'), '192.0.2.1');
				assert.equal(internal.headers.get('x-zatiaras-relay-client-ip'), null);
				assert.deepEqual(await internal.json(), { branch, username: 'kasir', password: 'uji' });
				const response = Response.json({ success: true });
				response.headers.append(
					'set-cookie',
					`${BRANCH_SESSION_COOKIE}=fixture-${branch}; Path=/; HttpOnly`
				);
				response.headers.append('set-cookie', 'zatiaras_csrf=csrf; Path=/');
				return response;
			}
			return Response.json({
				branch,
				url: internal.url,
				body: await internal.text(),
				...(internal.headers.has('x-zpos-web-intake-proof')
					? { intakeProof: internal.headers.get('x-zpos-web-intake-proof') }
					: {})
			});
		}
	});
	return { handle, called, outages };
}

export async function verifyPausedGatewayProbe(): Promise<void> {
	const probeKey = 'probe'.repeat(8);
	const env = { BRANCH_PRODUCTION_CANDIDATE: 'yes', BRANCH_GATEWAY_PROBE_SECRET: probeKey };
	const deployment = {
		mode: 'gateway',
		paused: true,
		publicOrigin: BRANCH_TEST_ORIGIN,
		routeSecret: BRANCH_ROUTE_SECRET,
		backends: BRANCH_BACKENDS
	} as const;
	const reached: string[] = [];
	const forward = async (request: Request) => {
		const url = new URL(request.url);
		assert.equal(url.pathname, PAUSED_CONNECTION_PATH);
		assert.equal(url.search, '');
		assert.equal(request.method, 'GET');
		assert.equal(request.headers.get('x-zpos-cutover-probe'), null);
		assert.equal(request.headers.get('cookie'), null);
		const branch = request.headers.get('x-zatiaras-relay-branch') as BranchId;
		assert.equal(url.origin, BRANCH_BACKENDS.get(branch)?.origin);
		assert.equal(request.headers.get('x-zatiaras-relay-key'), BRANCH_BACKENDS.get(branch)?.secret);
		reached.push(branch);
		return new Response(null, { status: branch === 'berau' ? 503 : 204 });
	};
	const request = (search: string, key = probeKey, method = 'GET', from = BRANCH_TEST_ORIGIN) =>
		new Request(`${from}${PAUSED_CONNECTION_PATH}?${search}`, {
			method,
			headers: { 'x-zpos-cutover-probe': key, cookie: 'ambient=ignored' }
		});
	for (const invalid of [
		request('branch=samarinda', 'invalid'),
		request('branch=samarinda', probeKey, 'POST'),
		request('branch=samarinda', probeKey, 'GET', 'https://wrong.test'),
		request('branch=samarinda&branch=berau')
	]) {
		assert.equal((await probePausedGateway(invalid, deployment, env, forward))?.status, 404);
	}
	assert.equal(
		(
			await probePausedGateway(
				request('branch=samarinda'),
				{ ...deployment, paused: false },
				env,
				forward
			)
		)?.status,
		404
	);
	assert.deepEqual(reached, []);
	assert.equal(
		await probePausedGateway(new Request(`${BRANCH_TEST_ORIGIN}/login`), deployment, env, forward),
		null
	);
	assert.equal(
		(await probePausedGateway(request('branch=samarinda'), deployment, env, forward))?.status,
		204
	);
	assert.equal(
		(await probePausedGateway(request('branch=berau'), deployment, env, forward))?.status,
		503
	);
	assert.deepEqual(reached, ['samarinda', 'berau']);
}
