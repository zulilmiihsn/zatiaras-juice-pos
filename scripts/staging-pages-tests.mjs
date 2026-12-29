import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deployBranchStagingPages } from './deploy-branch-staging-pages.mjs';
import {
	immutableAssetHash,
	immutablePageAssets,
	mergeVerifiedImmutableAssets,
	waitForPublicPagesAssets
} from './pages-release-assets.mjs';
import { read } from './staging-test-helpers.mjs';

export async function registerStagingPagesTests() {
	await test('Pages staging never moves the Worker if the project cannot be safely claimed', async (t) => {
		const options = {
			config: { name: 'zatiaraspos-staging' },
			account: '1'.repeat(32),
			token: '',
			sha: 'a'.repeat(40),
			prepareGateway: () => assert.fail('Cannot update gateway before Pages identity is verified')
		};
		await t.test('rejects an existing Git-connected project', async (t) => {
			const readMock = t.mock.method(globalThis, 'fetch', async () =>
				Response.json({
					success: true,
					result: {
						name: options.config.name,
						subdomain: 'zatiaraspos-staging.pages.dev',
						production_branch: 'main',
						source: { type: 'github' }
					}
				})
			);
			await assert.rejects(deployBranchStagingPages(options), /unggahan langsung/);
			assert.equal(readMock.mock.callCount(), 1);
			assert.equal(readMock.mock.calls[0].arguments[1].method, 'GET');
		});
		await t.test(
			'rejects a rolling staging rehearsal when the previous release is not live',
			async (t) => {
				const readMock = t.mock.method(globalThis, 'fetch', async () =>
					Response.json({
						success: true,
						result: {
							name: options.config.name,
							subdomain: 'zatiaraspos-staging.pages.dev',
							production_branch: 'main',
							canonical_deployment: {
								id: 'before',
								environment: 'production',
								deployment_trigger: { metadata: { commit_hash: 'b'.repeat(40), branch: 'main' } }
							}
						}
					})
				);
				await assert.rejects(
					deployBranchStagingPages({ ...options, previousSha: 'c'.repeat(40) }),
					/baseline.*aktif/i
				);
				assert.equal(readMock.mock.callCount(), 1);
			}
		);
		await t.test(
			'rolling rehearsal prepares assets then refuses a concurrent Pages change',
			async (t) => {
				const previousSha = 'b'.repeat(40);
				let reads = 0;
				let prepared = false;
				t.mock.method(globalThis, 'fetch', async () =>
					Response.json({
						success: true,
						result: {
							name: options.config.name,
							subdomain: 'zatiaraspos-staging.pages.dev',
							production_branch: 'main',
							canonical_deployment: {
								id: `deployment-${++reads}`,
								environment: 'production',
								deployment_trigger: { metadata: { commit_hash: previousSha, branch: 'main' } }
							}
						}
					})
				);
				await assert.rejects(
					deployBranchStagingPages({
						...options,
						previousSha,
						prepareGateway: () => {
							assert.equal(reads, 1);
							prepared = true;
						}
					}),
					/Pages staging berubah/
				);
				assert.equal(prepared, true);
				assert.equal(reads, 2);
			}
		);
		await t.test('does not touch Workers when Pages creation is denied', async (t) => {
			const requests = [];
			t.mock.method(globalThis, 'fetch', async (url, init) => {
				requests.push([url, init.method, init.body]);
				return init.method === 'GET'
					? new Response(null, { status: 404 })
					: Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 403 });
			});
			await assert.rejects(deployBranchStagingPages(options), /HTTP 403/);
			assert.deepEqual(
				requests.map(([url, method]) => [new URL(url).pathname, method]),
				[
					[`/client/v4/accounts/${options.account}/pages/projects/zatiaraspos-staging`, 'GET'],
					[`/client/v4/accounts/${options.account}/pages/projects`, 'POST']
				]
			);
			assert.deepEqual(JSON.parse(requests[1][2]), {
				name: options.config.name,
				production_branch: 'main'
			});
		});
	});

	await test('Pages checks immutable entrypoints referenced by backend SSR', () => {
		const app = '/_app/immutable/entry/app.26jU_AFV.js';
		const start = '/_app/immutable/entry/start.BwGQqvKX.js';
		const css = '/_app/immutable/assets/0.A-b_9.css';
		assert.deepEqual(
			immutablePageAssets(
				`<link href=".${css}"><script>import('.${start}');import('.${app}');import('.${app}')</script>`
			),
			[css, app, start]
		);
		assert.throws(
			() => immutablePageAssets('<html>paused</html>'),
			/Entry aplikasi tidak ditemukan/
		);
	});

	await test('Pages hash handles files and fetched response bytes identically', async () => {
		const bytes = Buffer.from('export const warning = "24 jam";');
		const response = new Response(bytes);
		assert.equal(immutableAssetHash(await response.arrayBuffer()), immutableAssetHash(bytes));
	});

	await test('Pages waits for public login and assets to converge after canonical promotion', async () => {
		const app = '/_app/immutable/entry/app.new.js';
		const expected = Buffer.from('matching bytes');
		const hashes = new Map([[app, immutableAssetHash(expected)]]);
		let current = true;
		let html = '/_app/immutable/entry/app.old.js';
		let asset = () => new Response(null, { status: 404 });
		const fetchPublic = async (path) =>
			path === '/login'
				? new Response(`<script>import('.${html}')</script>`, {
						headers: { 'x-zpos-gateway': 'branch-open' }
					})
				: asset();
		const verify = (delays, expectedLoginEntry) =>
			waitForPublicPagesAssets(fetchPublic, hashes, async () => current, {
				delays,
				expectedLoginEntry
			});
		await assert.rejects(verify([0]), /Login publik belum merujuk aset rilis/);
		hashes.set(html, immutableAssetHash(expected));
		await assert.rejects(verify([0], app), /Login publik belum memakai versi yang diminta/);
		hashes.delete(html);
		html = app;
		await assert.rejects(verify([0, 0]), /Aset publik tidak tersedia/);
		let attempts = 0;
		asset = () => (++attempts === 1 ? new Response(null, { status: 404 }) : new Response(expected));
		await verify([0, 0]);
		assert.equal(attempts, 2);
		asset = () => new Response('different bytes');
		await assert.rejects(verify([0, 0]), /Hash aset publik berbeda/);
		current = false;
		await assert.rejects(verify([0]), /Deployment Pages berubah/);
	});

	await test('Pages retains both immutable builds without copying mutable files or overwriting bytes', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'zpos-pages-retention-'));
		try {
			const oldRoot = join(dir, 'previous');
			const newRoot = join(dir, 'pages');
			const entry = '_app/immutable/entry';
			const chunks = '_app/immutable/chunks';
			const oldApp = `${entry}/app.old.js`;
			const newApp = `${entry}/app.new.js`;
			const shared = `${chunks}/shared.js`;
			const oldBytes = Buffer.from("import '../chunks/shared.js'");
			const sharedBytes = Buffer.from('export const example = 1;');
			await mkdir(join(oldRoot, entry), { recursive: true });
			await mkdir(join(oldRoot, chunks), { recursive: true });
			await mkdir(join(newRoot, entry), { recursive: true });
			await mkdir(join(newRoot, chunks), { recursive: true });
			await writeFile(join(oldRoot, oldApp), oldBytes);
			await writeFile(join(oldRoot, shared), sharedBytes);
			await writeFile(join(oldRoot, 'service-worker.js'), 'old worker');
			await writeFile(join(newRoot, newApp), 'new app');
			await writeFile(join(newRoot, shared), sharedBytes);
			await writeFile(join(newRoot, 'service-worker.js'), 'new worker');
			const files = {
				[oldApp]: immutableAssetHash(oldBytes),
				[shared]: immutableAssetHash(sharedBytes),
				'service-worker.js': immutableAssetHash(Buffer.from('old worker'))
			};
			const retain = (hashes = files) => mergeVerifiedImmutableAssets(oldRoot, newRoot, hashes);
			await retain();
			assert.deepEqual(await readFile(join(newRoot, oldApp)), oldBytes);
			assert.deepEqual(await readFile(join(newRoot, shared)), sharedBytes);
			assert.equal(await readFile(join(newRoot, newApp), 'utf8'), 'new app');
			assert.equal(await readFile(join(newRoot, 'service-worker.js'), 'utf8'), 'new worker');
			await assert.rejects(
				retain({ ...files, '_app/immutable/../../_worker.js': files[oldApp] }),
				/Path aset immutable tidak valid/
			);
			await assert.rejects(
				retain({ ...files, [oldApp]: 'a'.repeat(64) }),
				/Hash aset sebelumnya tidak cocok/
			);
			await writeFile(join(newRoot, shared), 'different bytes');
			await assert.rejects(
				retain(),
				/Kedua rilis memakai path immutable yang sama dengan isi berbeda/
			);
			assert.equal(await readFile(join(newRoot, shared), 'utf8'), 'different bytes');
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	await test('retired D1 mutation entrypoints refuse remote execution', () => {
		for (const [script, args, expected] of [
			[
				'd1-restore.mjs',
				['--database', 'DB_SAMARINDA_GROUP', '--file', 'does-not-exist.sql'],
				/Target legacy dipensiunkan/
			],
			['migrate-production.mjs', ['--live', '--apply'], /Migrasi remote legacy dinonaktifkan/],
			[
				'rollback-migration.mjs',
				['--live', '--apply', '--shard', 'DB_SAMARINDA_GROUP', '--file', 'does-not-exist.sql'],
				/Rollback remote legacy dinonaktifkan/
			],
			[
				'wipe-branch-history.mjs',
				[
					'--live',
					'--apply',
					'--branch',
					'samarinda',
					'--confirm',
					'samarinda',
					'--backup-manifest',
					'does-not-exist.json'
				],
				/Wipe remote legacy dinonaktifkan/
			]
		]) {
			const result = spawnSync(process.execPath, [`scripts/${script}`, ...args], {
				encoding: 'utf8',
				timeout: 15_000
			});
			assert.equal(result.status, 1, script);
			assert.match(result.stderr, expected);
		}
		const pkg = JSON.parse(read('package.json'));
		for (const script of [
			'deploy:all',
			'deploy:pages',
			'deploy:realtime',
			'staging:setup',
			'deploy:staging:pages',
			'deploy:staging:realtime',
			'd1:migrate:staging',
			'd1:migrate:live'
		])
			assert.equal(pkg.scripts[script], 'node scripts/retired-legacy-target.mjs');
	});
}
