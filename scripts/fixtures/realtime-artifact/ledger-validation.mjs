import test from 'node:test';
import assert from 'node:assert/strict';

export async function ledgerRejectionTests({ row, snapshot, request, databases, actors, repair }) {
	await test('compiled native ledger HTTP: malformed/domain/money tail rejects whole batch and PATCH without business/effect mutation', async () => {
		const invalid = [
			null,
			[],
			true,
			...[
				null,
				true,
				false,
				[],
				[1000],
				{},
				'',
				' ',
				'not-a-number',
				'0x10',
				'Infinity',
				-1,
				Number.MAX_SAFE_INTEGER + 1,
				'-1e-999',
				'9007199254740991.1'
			].map((nominal) => row('owned-http-invalid-tail', { nominal })),
			...[
				{ tipe: 'credit' },
				{ tipe: 'out' },
				{ jenis: 'modal' },
				{ sumber: 'unknown' },
				{ waktu: 'not-a-date' },
				{ metode_bayar: 'transfer' },
				{ deskripsi: '' }
			].map((extra) => row('owned-http-invalid-tail', extra))
		];
		for (const tail of invalid) {
			const before = await snapshot();
			assert.equal(
				(
					await request('samarinda', 'POST', '/api/buku-kas', {
						payload: [row('owned-http-invalid-head'), tail]
					})
				).status,
				400
			);
			assert.deepEqual(await snapshot(), before);
		}
		for (const nominal of [false, null, 'not-a-number', '-1e-999', '9007199254740991.1']) {
			const before = await snapshot();
			assert.equal(
				(
					await request('samarinda', 'PATCH', '/api/buku-kas', {
						where: { id: 'owned-http-canonical-samarinda' },
						payload: { revision: 1, nominal }
					})
				).status,
				400
			);
			assert.deepEqual(await snapshot(), before);
		}
	});
	await test('compiled native ledger HTTP: anonymous/CSRF/body-role/POS/foreign branch gates fail before mutation', async () => {
		const before = await snapshot();
		assert.equal(
			(
				await request(
					'samarinda',
					'POST',
					'/api/buku-kas',
					{ payload: row('owned-http-anon') },
					{ anonymous: true }
				)
			).status,
			401
		);
		const csrf = await request(
			'samarinda',
			'POST',
			'/api/buku-kas',
			{ payload: row('owned-http-csrf') },
			{ badCsrf: true }
		);
		assert.equal(csrf.status, 403);
		assert.equal(JSON.parse(csrf.body).code, 'CSRF_INVALID');
		assert.equal(
			(
				await request('samarinda', 'POST', '/api/buku-kas', {
					payload: row('owned-http-pos', { sumber: 'pos' })
				})
			).status,
			409
		);
		for (const foreign of ['balikpapan', 'berau']) {
			for (const role of ['pemilik', 'admin']) {
				await databases.DB_SAMARINDA_GROUP.prepare(
					'UPDATE profil SET role=? WHERE cabang_id=? AND id=?'
				)
					.bind(role, 'samarinda', actors.samarinda.id)
					.run();
				for (const body of [
					{ branch: foreign, payload: row('owned-http-foreign', { role: 'admin' }) },
					{
						payload: [
							row('owned-http-foreign-head'),
							row('owned-http-foreign-tail', { branch: foreign })
						]
					},
					{ payload: row('owned-http-foreign', { cabang_id: foreign }) }
				]) {
					const denied = await request('samarinda', 'POST', '/api/buku-kas', body);
					assert.equal(denied.status, 403);
					assert.match(JSON.parse(denied.body).message, /Branch tidak sesuai session/);
				}
				assert.equal(
					(
						await request('samarinda', 'PATCH', '/api/buku-kas', {
							where: { id: 'owned-http-canonical-samarinda' },
							payload: { revision: 1, nominal: 500, cabang_id: foreign }
						})
					).status,
					403
				);
			}
		}
		await repair('samarinda');
		assert.deepEqual(await snapshot(), before);
	});
}

export async function ledgerRecoveryTests({ databases, snapshot, request, row, stored }) {
	await test('compiled native ledger HTTP: late INSERT rollback leaves all shards/business/effect rows unchanged', async () => {
		const db = databases.DB_SAMARINDA_GROUP;
		await db
			.prepare(
				"CREATE TRIGGER owned_compiled_ledger_fault BEFORE INSERT ON buku_kas WHEN NEW.id='owned-http-fault-tail' BEGIN SELECT RAISE(ABORT,'OWNED_COMPILED_LEDGER_FAULT'); END"
			)
			.run();
		try {
			const before = await snapshot();
			assert.equal(
				(
					await request('samarinda', 'POST', '/api/buku-kas', {
						payload: [row('owned-http-fault-head'), row('owned-http-fault-tail')]
					})
				).status,
				500
			);
			assert.deepEqual(await snapshot(), before);
		} finally {
			await db.prepare('DROP TRIGGER owned_compiled_ledger_fault').run();
		}
	});
	await test('compiled native ledger HTTP: lost response body and concurrent identical retries leave one canonical ledger row', async () => {
		const id = 'owned-http-lost-response',
			body = { payload: row(id, { nominal: '2.50006e4' }) };
		await assert.rejects(
			request('samarinda', 'POST', '/api/buku-kas', body, { discardBody: true }),
			/OWNED_LEDGER_RESPONSE_LOST/
		);
		assert.equal(
			(await stored('samarinda', id)).nominal,
			25001,
			'Verify committed state before controlled identical retry'
		);
		const before = await snapshot();
		const responses = await Promise.all([
			request('samarinda', 'POST', '/api/buku-kas', body),
			request('samarinda', 'POST', '/api/buku-kas', body)
		]);
		for (const response of responses) {
			assert.equal(response.status, 200);
			assert.equal(JSON.parse(response.body).duplicate, true);
			assert.equal(JSON.parse(response.body).data[0].nominal, 25001);
		}
		assert.deepEqual(await snapshot(), before);
		const concurrentId = 'owned-http-concurrent-first';
		const firstWrites = await Promise.all([
			request('samarinda', 'POST', '/api/buku-kas', { payload: row(concurrentId) }),
			request('samarinda', 'POST', '/api/buku-kas', { payload: row(concurrentId) })
		]);
		assert.deepEqual(
			firstWrites.map((response) => response.status),
			[200, 200]
		);
		assert.equal(
			firstWrites.filter((response) => JSON.parse(response.body).duplicate === true).length,
			1
		);
		assert.equal(
			(
				await databases.DB_SAMARINDA_GROUP.prepare(
					'SELECT COUNT(*) AS n FROM buku_kas WHERE cabang_id=? AND id=?'
				)
					.bind('samarinda', concurrentId)
					.first()
			).n,
			1
		);
	});
}
