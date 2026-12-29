import assert from 'node:assert/strict';

export async function verifyBranchOriginIsolation({ backends, password, profile, recovery }) {
	const { exerciseBranchOrigin } = await import('../kiosk-browser.mjs');
	const readTotals = async (branch) => ({
		...(await backends
			.get(branch)
			.db.prepare('SELECT COUNT(*) AS n, SUM(nominal) AS total FROM buku_kas WHERE cabang_id=?')
			.bind(branch)
			.first())
	});
	const before = new Map();
	for (const branch of backends.keys()) before.set(branch, await readTotals(branch));
	await exerciseBranchOrigin({
		backends,
		password,
		username: profile.username,
		setQuota: (branch, fault) => recovery(branch, 'quota', fault),
		verify: async (branches) => {
			for (const branch of branches) {
				assert.deepEqual(await recovery(branch, 'project', null), { ok: true });
				assert.equal(await recovery(branch, 'projection-peek', null), null);
				const previous = before.get(branch);
				const actual = await readTotals(branch);
				assert.deepEqual(actual, { n: previous.n + 1, total: previous.total + 10000 });
				assert.equal(
					await backends
						.get(branch)
						.db.prepare('SELECT COUNT(*) AS n FROM sesi_toko WHERE cabang_id=? AND is_active=1')
						.bind(branch)
						.first('n'),
					0
				);
				before.set(branch, actual);
			}
			assert.deepEqual(await readTotals('samarinda'), before.get('samarinda'));
		}
	});
	await recovery('samarinda', 'quota', null);
	console.log('branch-origin: read/write/both quota isolated behind one origin');
}

export async function verifyBranchRollback({
	backends,
	recovery,
	profile,
	password,
	dispatchPost
}) {
	for (const [branch, { db }] of backends) {
		const post = recovery;
		if (process.argv.includes('--browser')) {
			await db
				.prepare(
					`INSERT INTO profil(id,cabang_id,username,password,role) VALUES ('fixture-owner','${branch}','pemilik-uji',?,'pemilik')`
				)
				.bind(profile.verifier)
				.run();
			const { exerciseKioskBrowser } = await import('../kiosk-browser.mjs');
			await exerciseKioskBrowser({
				db,
				branch,
				username: 'pemilik-uji',
				password,
				rollback: true,
				bridge: async (path, body) => {
					if (path === '/device/enroll') {
						assert.equal(body.userId, 'fixture-owner');
						assert.equal(body.username, 'pemilik-uji');
						return dispatchPost(`/${branch}${path}?recovery`, body);
					}
					if (path !== '/projection/rollback-production')
						return Response.json({ ok: false }, { status: 404 });
					assert.deepEqual(body, { branch });
					try {
						const response = await dispatchPost(`/${branch}/rollback?recovery`, body);
						const outcome = await response.json();
						if (outcome.failed || !response.ok) console.error(`${branch}: ${outcome.error}`);
						return Response.json(outcome, { status: response.status });
					} catch (cause) {
						console.error(`${branch}: bridge rollback lokal gagal`, cause);
						throw cause;
					}
				}
			});
		} else {
			assert.deepEqual(await post(branch, 'rollback', null), {
				ok: true,
				status: 'rolled-back'
			});
		}
		assert.deepEqual(await post(branch, 'rollback', null), { ok: true, status: 'rolled-back' });
		assert.match((await post(branch, 'activate', null)).error, /snapshot stok lama/);
		assert.equal(
			await db
				.prepare(`SELECT cabang_id FROM kiosk_shift_cutover WHERE cabang_id='${branch}'`)
				.first(),
			null
		);
		await db
			.prepare(
				`INSERT INTO sesi_toko(id,cabang_id,waktu_buka,kas_awal,is_active) VALUES ('legacy-after-rollback','${branch}','2026-01-01T00:00:00Z',0,1)`
			)
			.run();
		console.log(`coordinated-shift: ${branch} quota recovery and rollback verified`);
	}
}
