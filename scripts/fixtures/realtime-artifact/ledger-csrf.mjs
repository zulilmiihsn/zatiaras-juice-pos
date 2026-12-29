import test from 'node:test';
import assert from 'node:assert/strict';

export async function ledgerCsrfTests({
	actors,
	wireResponse,
	WorkerRequest,
	row,
	stored,
	snapshot,
	databases,
	branches,
	request
}) {
	await test('compiled native CSRF: interleaved established-cookie refreshes preserve both mutation attempts', async () => {
		const sid = `zatiaras_sid=${actors.samarinda.sid}`;
		async function refresh(cookie) {
			const response = await wireResponse(
				'pages',
				new WorkerRequest('https://compiled.invalid/api/csrf', { headers: { Cookie: cookie } })
			);
			assert.equal(response.status, 200);
			const token = JSON.parse(response.body).token;
			assert.ok(
				typeof token === 'string' && /^[a-f0-9]{64}$/.test(token),
				'Server must mint full-entropy token shape'
			);
			const issued = response.headers['set-cookie']
				?.find((value) => value.startsWith('zatiaras_csrf='))
				?.split(';')[0];
			assert.ok(
				issued === `zatiaras_csrf=${token}`,
				'Issued cookie/header coherence; no secret output'
			);
			return { token, cookie: `${sid}; ${issued}` };
		}
		let jar = (await refresh(sid)).cookie;
		const statuses = [];
		for (let attempt = 0; attempt < 2; attempt++) {
			const intended = await refresh(jar);
			// A second legitimate caller finishes its GET between token acquisition and mutation.
			const competing = await refresh(intended.cookie);
			jar = competing.cookie;
			const response = await wireResponse(
				'pages',
				new WorkerRequest('https://compiled.invalid/api/buku-kas', {
					method: 'POST',
					headers: {
						Cookie: jar,
						'X-CSRF-Token': intended.token,
						'Content-Type': 'application/json'
					},
					body: JSON.stringify({ payload: row('owned-csrf-interleaved') })
				})
			);
			statuses.push(response.status);
		}
		assert.deepEqual(
			statuses,
			[200, 200],
			'Established-cookie interleaving must not exhaust the one-retry budget'
		);
		assert.equal((await stored('samarinda', 'owned-csrf-interleaved')).nominal, 100000);
		const beforeDenied = await snapshot();
		for (const headers of [
			{ Cookie: jar },
			{ Cookie: jar, 'X-CSRF-Token': 'owned-mismatch' },
			{ Cookie: sid, 'X-CSRF-Token': 'owned-without-cookie' }
		]) {
			const denied = await wireResponse(
				'pages',
				new WorkerRequest('https://compiled.invalid/api/buku-kas', {
					method: 'POST',
					headers: { ...headers, 'Content-Type': 'application/json' },
					body: JSON.stringify({ payload: row('owned-csrf-denied') })
				})
			);
			assert.equal(denied.status, 403);
			assert.equal(JSON.parse(denied.body).code, 'CSRF_INVALID');
		}
		assert.deepEqual(
			await snapshot(),
			beforeDenied,
			'CSRF failures cannot mutate business/audit rows'
		);
		for (const invalid of ['', 'short-owned-cookie', 'A'.repeat(64), 'a'.repeat(65)]) {
			const issued = await wireResponse(
				'pages',
				new WorkerRequest('https://compiled.invalid/api/csrf', {
					headers: { Cookie: `${sid}; zatiaras_csrf=${invalid}` }
				})
			);
			assert.equal(issued.status, 200);
			assert.match(JSON.parse(issued.body).token, /^[a-f0-9]{64}$/);
			assert.equal(issued.headers['cache-control'], 'no-store');
			assert.ok(issued.headers.vary?.includes('Cookie'));
			const cookie = issued.headers['set-cookie'].find((value) =>
				value.startsWith('zatiaras_csrf=')
			);
			assert.ok(/;\s*Secure(?:;|$)/i.test(cookie), 'Compiled cookie stays Secure');
			assert.ok(
				/;\s*SameSite=Strict(?:;|$)/i.test(cookie),
				'Compiled cookie stays SameSite Strict'
			);
			assert.ok(/;\s*Max-Age=7200(?:;|$)/i.test(cookie), 'Existing two-hour cookie expiry remains');
		}
		assert.equal(
			(
				await databases.DB_SAMARINDA_GROUP.prepare(
					"SELECT COUNT(*) AS count FROM buku_kas WHERE id='owned-csrf-interleaved'"
				).first()
			).count,
			1
		);
	});
	await test('compiled native ledger HTTP: three branches canonical create/same-intent replay/PATCH', async () => {
		for (const branch of Object.keys(branches)) {
			// buku_kas.id is globally unique within a shard, including other branches.
			const id = `owned-http-canonical-${branch}`;
			for (let attempt = 0; attempt < 2; attempt++) {
				const response = await request(branch, 'POST', '/api/buku-kas', { payload: row(id) });
				assert.equal(response.status, 200, `Canonical ${branch} attempt ${attempt}`);
				const body = JSON.parse(response.body);
				assert.equal(body.data[0].nominal, 100000);
				assert.equal(body.data[0].metode_bayar, 'non-tunai');
				assert.equal(body.data[0].cabang_id, branch);
				assert.equal(body.duplicate === true, attempt === 1);
			}
			assert.equal(
				(
					await databases[branches[branch]]
						.prepare('SELECT COUNT(*) AS n FROM buku_kas WHERE cabang_id=? AND id=?')
						.bind(branch, id)
						.first()
				).n,
				1
			);
			const patch = await request(branch, 'PATCH', '/api/buku-kas', {
				where: { id },
				payload: { revision: 0, nominal: '2.50006e4' }
			});
			assert.equal(patch.status, 200);
			assert.deepEqual(
				{ ...(await stored(branch, id)) },
				{ nominal: 25001, metode_bayar: 'non-tunai', revision: 1, cabang_id: branch }
			);
		}
	});
}
