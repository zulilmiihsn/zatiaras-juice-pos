import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	snapshotBuiltAssets,
	verifyBuiltSnapshot,
	ensureCompiledTlsReady
} from '../../test-fixtures/compiled-browser.mjs';
import assert from 'node:assert/strict';
import { RealtimeDurableObject } from '../../../src/lib/server/realtimeDurableObject.js';
import {
	renderRealtimeWorker,
	verifyPatchedWorker,
	interceptMarker,
	validateAdapterModule,
	compileRealtimeEntry,
	main
} from '../../export-durable-objects.mjs';
import { ADAPTER, authFixture, NOW } from './auth-fixture.mjs';
import { pathToFileURL } from 'node:url';
import { getAuthSession } from '../../../src/lib/server/sessionStore.ts';
import { spawnSync } from 'node:child_process';

export async function sourceTests() {
	await test('compiled browser snapshot preserves public bytes and excludes Worker/config bytes', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'owned compiled assets '));
		try {
			const source = join(directory, 'source'),
				target = join(directory, 'target');
			await mkdir(join(source, '_app'), { recursive: true });
			await writeFile(join(source, '_app', 'client.js'), 'export const actual=1;');
			await writeFile(join(source, '_worker.js'), 'PRIVATE_WORKER_FIXTURE');
			await writeFile(join(source, '_headers'), 'PRIVATE_CONFIG_FIXTURE');
			const snapshot = await snapshotBuiltAssets(source, target);
			assert.deepEqual(snapshot.publicFiles, ['_app/client.js']);
			assert.equal(
				await readFile(join(target, '_app', 'client.js'), 'utf8'),
				'export const actual=1;'
			);
			assert.deepEqual((await readdir(target)).sort(), ['_app']);
			await writeFile(join(source, '_app', 'client.js'), 'changed');
			await assert.rejects(verifyBuiltSnapshot(source, snapshot.hashes), /Build bytes changed/);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
	await test('compiled browser snapshot rejects empty client inventory and symlink escape before serving', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'owned compiled assets negative '));
		try {
			const source = join(directory, 'source'),
				target = join(directory, 'target');
			await mkdir(source);
			await assert.rejects(
				snapshotBuiltAssets(source, target),
				/Actual compiled client assets required/
			);
			await mkdir(join(directory, 'outside'));
			await symlink(join(directory, 'outside'), join(source, 'escape'), 'junction');
			await assert.rejects(snapshotBuiltAssets(source, target), /refuses symlinks/);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
	await test('compiled browser snapshot detects added build files instead of certifying a mutable build', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'owned compiled assets inventory '));
		try {
			const source = join(directory, 'source'),
				target = join(directory, 'target');
			await mkdir(join(source, '_app'), { recursive: true });
			await writeFile(join(source, '_app', 'client.js'), 'compiled');
			const snapshot = await snapshotBuiltAssets(source, target);
			await writeFile(join(source, '_app', 'extra.js'), 'extra');
			await assert.rejects(
				verifyBuiltSnapshot(source, snapshot.hashes),
				/Build bytes changed|inventory changed/
			);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
	await test('compiled TLS readiness rejects foreign/credential origins and changed deadlines before network', async () => {
		for (const origin of [
			'http://127.0.0.1:1234',
			'https://foreign.invalid:1234',
			'https://owner:fixture@127.0.0.1:1234',
			'https://127.0.0.1:1234/login',
			'https://127.0.0.1:1234?x=1'
		]) {
			await assert.rejects(
				ensureCompiledTlsReady(origin, 120000, 'unused'),
				/exact owned TLS loopback/
			);
		}
		for (const budget of [0, -1, 120001, 1.5])
			await assert.rejects(
				ensureCompiledTlsReady('https://127.0.0.1:1234', budget, 'unused'),
				/startup budget/
			);
	});
	await test('real DO acknowledges normal/reserved close and tolerates an already-closed peer', async () => {
		const hub = new RealtimeDurableObject({}, {});
		const received = [];
		const socket = {
			close(code, reason) {
				received.push({ code, reason });
			}
		};
		await hub.webSocketClose(socket, 1000);
		await hub.webSocketClose(socket, 1006);
		assert.deepEqual(received, [
			{ code: 1000, reason: 'peer closed' },
			{ code: 1000, reason: 'peer closed' }
		]);
		await assert.doesNotReject(() =>
			hub.webSocketClose(
				{
					close() {
						throw new Error('OWNED_ALREADY_CLOSED');
					}
				},
				1000
			)
		);
	});
	await test('explicit wrapper delegates/preserves exports without generated variable names', () => {
		const wrapper = renderRealtimeWorker();
		assert.equal(verifyPatchedWorker(wrapper), true);
		assert.equal(wrapper.split(interceptMarker).length - 1, 1);
		assert.ok(wrapper.includes('return adapter.fetch(request, env, context);'));
		assert.ok(wrapper.includes("export * from './_worker.sveltekit.js'"));
		assert.doesNotMatch(wrapper, /auth_sessions|SELECT|worker_default|env2/);
		assert.equal(renderRealtimeWorker(), wrapper);
		assert.throws(() => verifyPatchedWorker(wrapper + '\n//tampered'), /contract mismatch/);
		assert.throws(() => verifyPatchedWorker(ADAPTER), /contract mismatch/);
	});
	await test('adapter AST validates renamed/arbitrary default exports and rejects invalid modules', () => {
		for (const code of [
			ADAPTER,
			'export default {fetch(){}};',
			'export default function worker(){}'
		])
			assert.equal(validateAdapterModule(code), true);
		for (const code of ['const x={};', 'export default {', 'not a module'])
			assert.throws(() => validateAdapterModule(code), /valid ESM/);
	});
	const directory = await mkdtemp(join(tmpdir(), 'zatiaras canonical auth & '));
	try {
		const compiled = await compileRealtimeEntry();
		await writeFile(join(directory, 'auth.mjs'), compiled, { mode: 0o600, flag: 'wx' });
		const { handleRealtimeRequest: handler } = await import(
			pathToFileURL(join(directory, 'auth.mjs')).href
		);
		await test('compiled legacy pause denies Pages and realtime before invoking any binding', async () => {
			for (const [method, path] of [
				['GET', '/login'],
				['POST', '/api/pos/transaction'],
				['PATCH', '/api/sesi-toko'],
				['GET', '/api/realtime']
			]) {
				const request = new Request('https://local.invalid' + path, { method });
				const result = await handler(request, { LEGACY_CUTOVER_STATE: 'paused' });
				assert.equal(result.status, 503);
				assert.equal(result.headers.get('cache-control'), 'no-store');
				assert.equal((await result.json()).message, 'Kasir sedang dalam pemeliharaan');
			}
			assert.equal(
				await handler(new Request('https://local.invalid/login'), { LEGACY_CUTOVER_STATE: 'open' }),
				null
			);
		});
		for (const mutation of [
			'unknown-role',
			'deleted-profile',
			'wrong-profile-branch',
			'expired-session',
			'revoked-session'
		]) {
			await test(`generated consumer rejects ${mutation} using canonical live authority`, async () => {
				const f = authFixture(),
					originalNow = Date.now;
				Date.now = () => NOW;
				try {
					if (mutation === 'unknown-role') f.sqlite.exec("UPDATE profil SET role='supervisor'");
					if (mutation === 'deleted-profile') f.sqlite.exec('DELETE FROM profil');
					if (mutation === 'wrong-profile-branch')
						f.sqlite.exec("UPDATE profil SET cabang_id='balikpapan'");
					if (mutation === 'expired-session')
						f.sqlite.prepare('UPDATE auth_sessions SET expires_at=?').run(NOW);
					if (mutation === 'revoked-session') f.sqlite.exec('DELETE FROM auth_sessions');
					assert.equal(await getAuthSession({ env: f.env }, f.sid), null);
					assert.equal((await handler(f.request(), f.env)).status, 401);
					assert.equal(f.visits.length, 0, 'Unauthorized requests must never reach the DO');
				} finally {
					Date.now = originalNow;
					f.sqlite.close();
				}
			});
		}
		await test('generated branch policy preserves canonical admin and rejects ordinary foreign branches', async () => {
			const f = authFixture(),
				originalNow = Date.now;
			Date.now = () => NOW;
			try {
				assert.equal((await handler(f.request('balikpapan'), f.env)).status, 403);
				assert.equal(f.visits.length, 0);
				// Cross-site WebSocket hijacking: a valid session cookie from a foreign page never reaches the DO.
				const foreign = f.request();
				foreign.headers.set('Origin', 'https://attacker.invalid');
				assert.equal((await handler(foreign, f.env)).status, 403);
				const sameOrigin = f.request();
				sameOrigin.headers.set('Origin', 'https://local.invalid');
				assert.equal((await handler(sameOrigin, f.env)).status, 200);
				assert.deepEqual(f.visits, ['samarinda']);
				f.visits.length = 0;
				f.sqlite.exec("UPDATE profil SET role=' ADMIN '");
				assert.equal((await getAuthSession({ env: f.env }, f.sid)).role, 'admin');
				assert.equal((await handler(f.request('berau'), f.env)).status, 200);
				assert.deepEqual(f.visits, ['berau']);
			} finally {
				Date.now = originalNow;
				f.sqlite.close();
			}
		});
		await test('DB outage sanitized; malformed/missing credentials fail closed', async () => {
			const f = authFixture(),
				originalNow = Date.now;
			Date.now = () => NOW;
			try {
				const broken = {
					...f.env,
					DB_SAMARINDA_GROUP: {
						prepare() {
							throw new Error('OWNED_SENSITIVE_DATABASE_DETAIL');
						}
					}
				};
				const response = await handler(f.request(), broken);
				assert.equal(response.status, 503);
				assert.doesNotMatch(await response.text(), /OWNED_SENSITIVE_DATABASE_DETAIL/);
				for (const sid of ['%E0%A4%A', '', 'berau.not-the-session', 'constructor.fake'])
					assert.equal((await handler(f.request('samarinda', sid), f.env)).status, 401);
			} finally {
				Date.now = originalNow;
				f.sqlite.close();
			}
		});
		await test('live role/username, prefix scope, branch/method/nonupgrade/missing hub and normal delegation', async () => {
			const f = authFixture(),
				originalNow = Date.now;
			Date.now = () => NOW;
			try {
				for (const role of [' KASIR ', 'pemilik', 'admin']) {
					f.sqlite.prepare('UPDATE profil SET role=?').run(role);
					assert.equal((await handler(f.request(), f.env)).status, 200);
					assert.equal((await getAuthSession({ env: f.env }, f.sid)).username, 'live-name');
				}
				assert.equal((await handler(f.request('__proto__'), f.env)).status, 400);
				assert.equal((await handler(f.request('samarinda', f.sid, 'POST'), f.env)).status, 405);
				assert.equal(
					(
						await handler(
							new Request('https://local.invalid/api/realtime', {
								headers: { Cookie: `zatiaras_sid=${f.sid}` }
							}),
							f.env
						)
					).status,
					426
				);
				assert.equal(
					(await handler(f.request(), { ...f.env, REALTIME_HUB: undefined })).status,
					503
				);
				assert.equal(await handler(new Request('https://local.invalid/login'), f.env), null);
				f.sqlite.exec(
					"UPDATE auth_sessions SET cabang_id='balikpapan'; UPDATE profil SET cabang_id='balikpapan'"
				);
				assert.equal(await getAuthSession({ env: f.env }, f.sid), null);
				assert.equal((await handler(f.request(), f.env)).status, 401);
			} finally {
				Date.now = originalNow;
				f.sqlite.close();
			}
		});
		await test('actual generator is byte-idempotent, preserves adapter, and refuses tampered/legacy modules before write', async () => {
			await writeFile(join(directory, '_worker.js'), ADAPTER);
			await main(directory);
			const first = await readFile(join(directory, '_worker.js'), 'utf8');
			assert.equal(await readFile(join(directory, '_worker.sveltekit.js'), 'utf8'), ADAPTER);
			const auth = await readFile(join(directory, '_worker.auth.js'), 'utf8');
			await main(directory);
			assert.equal(await readFile(join(directory, '_worker.js'), 'utf8'), first);
			assert.equal(await readFile(join(directory, '_worker.auth.js'), 'utf8'), auth);
			for (const invalid of [
				'// ZATIARAS_REALTIME_WORKER_INTERCEPT\n' + ADAPTER,
				'export default {'
			]) {
				await writeFile(join(directory, '_worker.js'), invalid);
				await assert.rejects(() => main(directory), /Legacy session-only|valid ESM/);
				assert.equal(await readFile(join(directory, '_worker.js'), 'utf8'), invalid);
			}
		});
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
	await test('deploy:check validates external DO, shared shard configuration and cron', () => {
		const r = spawnSync(process.execPath, ['scripts/verify-cloudflare-deploy-config.mjs'], {
			encoding: 'utf8',
			stdio: 'pipe',
			env: {
				...process.env,
				CLOUDFLARE_API_TOKEN: 'dummy-ci-token-32-karakter-xxxx',
				POS_PRICE_SIGNING_KEY: 'dummy-ci-signing-key-32-karakter-x'
			}
		});
		assert.equal(r.status, 0, r.stderr || r.stdout);
		assert.match(r.stdout, /deploy config looks ready/);
	});
}
