import assert from 'node:assert/strict';
import { stagingAlias, publicOrigin } from './topology.mjs';

export async function verifyGatewayRouting({ pagesOrigin, runtime }) {
	const alias = await runtime.dispatchFetch(stagingAlias + '//example.test/login?tab=1', {
		redirect: 'manual'
	});
	assert.equal(alias.status, 302);
	assert.equal(alias.headers.get('location'), publicOrigin + '//example.test/login?tab=1');
	assert.equal(alias.headers.get('cache-control'), 'no-store');
	await alias.body?.cancel();
	const aliasPost = await runtime.dispatchFetch(stagingAlias + '/api/veriflogin', {
		method: 'POST',
		redirect: 'manual'
	});
	assert.equal(aliasPost.status, 421, 'the old hostname must not relay mutations');
	await aliasPost.body?.cancel();
	const pausedPage = await runtime.dispatchFetch(pagesOrigin('paused') + '/login');
	assert.equal(pausedPage.status, 503);
	assert.equal(pausedPage.headers.get('x-zpos-gateway'), 'branch-paused');
	assert.equal((await pausedPage.json()).message, 'Kasir sedang dalam pemeliharaan');
	const openPage = await runtime.dispatchFetch(pagesOrigin('open') + '/login');
	assert.equal(openPage.status, 200);
	assert.equal(openPage.headers.get('x-zpos-gateway'), 'branch-open');
	assert.match(await openPage.text(), /Masuk untuk memulai sesi kasir/);
	const csrf = await runtime.dispatchFetch(pagesOrigin('open') + '/api/csrf');
	assert.equal(csrf.status, 200);
	assert.ok(typeof (await csrf.json()).token === 'string');
	const unknown = await runtime.dispatchFetch(pagesOrigin('open') + '/api/veriflogin', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ branch: 'not-a-branch' })
	});
	assert.equal(unknown.status, 400);
	await unknown.body?.cancel();
}

export async function verifyPreparedBackend({
	passwordHash,
	migrations,
	readyBackend,
	readyOrigin,
	activationSecret,
	seed,
	relayKeys,
	runtime,
	maintenanceSecret
}) {
	const { db: preparedDb } = await seed(
		'berau',
		passwordHash,
		migrations,
		readyBackend.name,
		false
	);
	const readyProbe = readyOrigin + '/internal/cutover/connection';
	const headers = { 'x-zatiaras-relay-key': relayKeys.berau, 'x-zatiaras-relay-branch': 'berau' };
	assert.equal((await runtime.dispatchFetch(readyProbe)).status, 401);
	const readiness = await runtime.dispatchFetch(readyProbe, { headers });
	assert.equal(readiness.status, 204, 'Production-style preparation must not need a live shift');
	assert.equal(readiness.headers.get('x-zpos-operational-ready'), 'yes');
	assert.equal(readiness.headers.get('x-zpos-coordinator-shift'), 'uninitialized');
	assert.equal((await runtime.dispatchFetch(readyOrigin + '/login', { headers })).status, 503);
	assert.equal(
		(
			await runtime.dispatchFetch(readyOrigin + '/internal/maintenance/start', {
				method: 'POST',
				headers: { 'x-maintenance-secret': maintenanceSecret }
			})
		).status,
		404
	);
	assert.equal(
		await preparedDb
			.prepare("SELECT count(*) AS n FROM kiosk_shift_cutover WHERE cabang_id='berau'")
			.first('n'),
		0
	);
	assert.equal(
		await preparedDb
			.prepare("SELECT stok FROM produk WHERE cabang_id='berau' AND id='juice'")
			.first('stok'),
		5
	);
	const activatePath = readyOrigin + '/internal/cutover/activate';
	const activate = (key, method = 'POST') =>
		runtime.dispatchFetch(activatePath, {
			method,
			headers: { ...headers, 'x-zpos-cutover-activation': key }
		});
	assert.equal(
		(
			await runtime.dispatchFetch(activatePath, {
				method: 'POST',
				headers: { 'x-zpos-cutover-activation': activationSecret }
			})
		).status,
		401
	);
	assert.equal((await activate('invalid')).status, 404);
	assert.equal((await activate(activationSecret, 'GET')).status, 404);
	assert.equal(
		await preparedDb
			.prepare("SELECT count(*) AS n FROM kiosk_shift_cutover WHERE cabang_id='berau'")
			.first('n'),
		0
	);
	for (let attempt = 0; attempt < 2; attempt++) {
		const activation = await activate(activationSecret);
		assert.equal(activation.status, 204);
		assert.equal(activation.headers.get('x-zpos-coordinator-shift'), 'closed');
	}
	assert.equal(
		await preparedDb
			.prepare("SELECT count(*) AS n FROM kiosk_shift_cutover WHERE cabang_id='berau'")
			.first('n'),
		1
	);
	assert.equal(
		await preparedDb
			.prepare("SELECT count(*) AS n FROM sesi_toko WHERE cabang_id='berau' AND is_active=1")
			.first('n'),
		0
	);
	assert.equal((await runtime.dispatchFetch(readyOrigin + '/login', { headers })).status, 503);
}
