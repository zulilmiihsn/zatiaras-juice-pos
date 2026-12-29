import test from 'node:test';
import assert from 'node:assert/strict';
import { socketMessage, closeSocket } from './sockets.mjs';

export async function compiledRealtimeTests({
	pages,
	WorkerRequest,
	credentials,
	databases,
	connect,
	runtime,
	wireResponse,
	request,
	sockets
}) {
	await test('actual built Pages module delegates to compiled SvelteKit session route', async () => {
		const response = await pages.fetch(
			new WorkerRequest('https://compiled.invalid/api/session', {
				headers: { Cookie: `zatiaras_sid=${credentials.samarinda}` }
			})
		);
		assert.equal(response.status, 200);
		const body = await response.json();
		assert.equal(body.authenticated, true);
		assert.equal(body.user.role, 'pemilik');
		assert.equal(body.user.username, 'owned-samarinda');

		const pageResponse = (path, sid) =>
			pages.fetch(
				new WorkerRequest(`https://compiled.invalid${path}`, {
					redirect: 'manual',
					headers: sid ? { Cookie: `zatiaras_sid=${sid}` } : {}
				})
			);
		for (const path of ['/laporan', '/pengaturan/pemilik/arsip']) {
			const anonymous = await pageResponse(path);
			assert.equal(anonymous.status, 303);
			assert.equal(anonymous.headers.get('Location'), '/login?reason=unauthorized');
			await anonymous.text();
		}
		const db = databases.DB_SAMARINDA_GROUP;
		for (const role of ['pemilik', 'kasir', 'admin']) {
			await db
				.prepare("UPDATE profil SET role=? WHERE cabang_id='samarinda' AND id='owned-samarinda'")
				.bind(role)
				.run();
			const archive = await pageResponse('/pengaturan/pemilik/arsip', credentials.samarinda);
			// Admin setara pemilik di halaman arsip.
			const canOpenArchive = role === 'pemilik' || role === 'admin';
			assert.equal(archive.status, canOpenArchive ? 200 : 303);
			if (!canOpenArchive) assert.equal(archive.headers.get('Location'), '/unauthorized');
			await archive.text();
		}
		await db
			.prepare(
				"UPDATE profil SET role='pemilik' WHERE cabang_id='samarinda' AND id='owned-samarinda'"
			)
			.run();
	});
	await test('actual built entry + external real DO: all branches connect, heartbeat, fanout, isolation and reconnect', async () => {
		const a = await connect('samarinda'),
			b = await connect('samarinda'),
			sibling = await connect('balikpapan'),
			foreign = await connect('berau');
		const pong = socketMessage(a, 'pong');
		a.send('ping');
		await pong;
		const ns = await runtime.getDurableObjectNamespace('REALTIME_HUB', 'realtime');
		const publish = async (branch, payload) =>
			ns
				.get(ns.idFromName(branch))
				.fetch('https://do.invalid/publish', { method: 'POST', body: JSON.stringify(payload) });
		const payload = {
				table: 'produk',
				action: 'update',
				id: 'owned-fanout',
				data: { marker: 'same-branch' }
			},
			encoded = JSON.stringify(payload);
		let leaked = 0;
		const rejectLeak = (event) => {
			if (String(event.data) === encoded) leaked++;
		};
		sibling.addEventListener('message', rejectLeak);
		foreign.addEventListener('message', rejectLeak);
		const received = [socketMessage(a, encoded), socketMessage(b, encoded)];
		assert.equal((await (await publish('samarinda', payload)).json()).delivered, 2);
		await Promise.all(received);
		// Independent branch round-trips fence the observation without sleep-based assertions.
		const fences = [socketMessage(sibling, 'pong'), socketMessage(foreign, 'pong')];
		sibling.send('ping');
		foreign.send('ping');
		await Promise.all(fences);
		assert.equal(leaked, 0);
		await closeSocket(a, 'owned reconnect');
		const reconnected = await connect('samarinda');
		const heartbeat = socketMessage(reconnected, 'pong');
		reconnected.send('ping');
		await heartbeat;
	});
	await test('compiled D1 live authority rejects unknown/deleted/wrong-profile/expired/revoked/prefix and foreign sessions', async () => {
		const db = databases.DB_SAMARINDA_GROUP,
			sid = credentials.samarinda;
		const repair = async () => {
			await db
				.prepare(
					"INSERT OR REPLACE INTO profil(id,cabang_id,username,password,role)VALUES('owned-samarinda','samarinda','owned-samarinda','unusable-fixture-hash','pemilik')"
				)
				.run();
			await db
				.prepare("UPDATE auth_sessions SET cabang_id='samarinda',expires_at=? WHERE id=?")
				.bind(Number.MAX_SAFE_INTEGER, sid)
				.run();
		};
		for (const role of [' KASIR ', 'pemilik', 'admin']) {
			await db.prepare("UPDATE profil SET role=? WHERE id='owned-samarinda'").bind(role).run();
			const authorized = await connect('samarinda');
			await closeSocket(authorized, 'owned role matrix');
		}
		await repair();
		for (const mutation of [
			"UPDATE profil SET role='supervisor' WHERE id='owned-samarinda'",
			"DELETE FROM profil WHERE id='owned-samarinda'",
			"UPDATE profil SET cabang_id='balikpapan' WHERE id='owned-samarinda'",
			"UPDATE auth_sessions SET expires_at=0 WHERE user_id='owned-samarinda'",
			[
				"UPDATE auth_sessions SET cabang_id='balikpapan' WHERE user_id='owned-samarinda'",
				"UPDATE profil SET cabang_id='balikpapan' WHERE id='owned-samarinda'"
			]
		]) {
			const statements = Array.isArray(mutation) ? mutation : [mutation];
			await db.batch(statements.map((sql) => db.prepare(sql)));
			const denied = await wireResponse('pages', request('samarinda'));
			assert.equal(denied.status, 401);
			assert.doesNotMatch(denied.body, /SELECT|auth_sessions|database_id/);
			await db.prepare("DELETE FROM profil WHERE id='owned-samarinda'").run();
			await repair();
		}
		for (const foreignBranch of ['balikpapan', 'berau']) {
			const denied = await wireResponse('pages', request(foreignBranch, sid));
			assert.equal(denied.status, 403);
			assert.doesNotMatch(denied.body, /SELECT|auth_sessions|database_id/);
		}
		await db.prepare("UPDATE profil SET role=' ADMIN ' WHERE id='owned-samarinda'").run();
		const response = await pages.fetch(request('berau', sid));
		assert.equal(response.status, 101);
		response.webSocket.accept();
		sockets.push(response.webSocket);
		await repair();
		await db.prepare('DELETE FROM auth_sessions WHERE id=?').bind(sid).run();
		const revoked = await wireResponse('pages', request('samarinda'));
		assert.equal(revoked.status, 401);
		assert.doesNotMatch(revoked.body, /SELECT|auth_sessions|database_id/);
	});
	await test('compiled invalid cookie/branch/method/nonupgrade and missing bindings fail closed', async () => {
		const expectStatus = async (worker, req, status, label) => {
			const response = await wireResponse(worker, req);
			assert.equal(response.status, status, label);
			assert.doesNotMatch(response.body, /SELECT|auth_sessions|database_id/);
		};
		for (const [index, cookie] of ['', '%E0%A4%A', 'constructor.invalid'].entries())
			await expectStatus('pages', request('berau', cookie), 401, `credential fixture ${index}`);
		await expectStatus('pages', request('__proto__', credentials.berau), 400, 'invalid branch');
		await expectStatus('pages', request('berau', credentials.berau, false, 'POST'), 405, 'method');
		await expectStatus('pages', request('berau', credentials.berau, false), 426, 'nonupgrade');
		for (const worker of ['no-hub', 'no-db'])
			await expectStatus(worker, request('berau'), 503, worker);
		const noHubDb = await runtime.getD1Database('DB_BERAU_GROUP', 'no-hub');
		assert.equal(
			(await noHubDb.prepare("SELECT id FROM profil WHERE id='owned-berau'").first()).id,
			'owned-berau',
			'Missing-hub fixture must still have live DB authority'
		);
		const db = databases.DB_BERAU_GROUP;
		await db.prepare('ALTER TABLE profil RENAME TO owned_authority_outage').run();
		try {
			await expectStatus('pages', request('berau'), 503, 'actual D1 auth query outage');
		} finally {
			await db.prepare('ALTER TABLE owned_authority_outage RENAME TO profil').run();
		}
	});
}
