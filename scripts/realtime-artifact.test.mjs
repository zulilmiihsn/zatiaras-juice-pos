import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
	verifyBuiltSnapshot,
	seedCompiledBrowser,
	compiledFixtureCertificate,
	runCompiledBrowser
} from './test-fixtures/compiled-browser.mjs';
import { verifyPatchedWorker } from './export-durable-objects.mjs';
import {
	reportArtifactHashes,
	bundleCompiledPages
} from './fixtures/realtime-artifact/compiled-bundle.mjs';
import { compiledRealtimeTests } from './fixtures/realtime-artifact/compiled-realtime.mjs';
import { NOW } from './fixtures/realtime-artifact/auth-fixture.mjs';
import { sourceTests } from './fixtures/realtime-artifact/source-tests.mjs';
import { closeSocket } from './fixtures/realtime-artifact/sockets.mjs';
import { compiledLedgerHttpTests } from './fixtures/realtime-artifact/ledger-http.mjs';

async function compiledTests() {
	const {
		Miniflare,
		convertV4MiniflareOptions,
		Request: WorkerRequest
	} = await import('miniflare');
	const root = process.cwd(),
		entry = resolve('.svelte-kit/cloudflare/_worker.js');
	verifyPatchedWorker(await readFile(entry, 'utf8'));
	const directory = await mkdtemp(join(tmpdir(), 'zatiaras built worker & '));
	let runtime;
	let retainOwnedState = false;
	const browserMode = process.argv.includes('--browser');
	const sockets = [];
	try {
		const {
			common,
			browserModules,
			modules,
			d1Databases,
			assetsPath,
			doFile,
			assetsSnapshot,
			doSource
		} = await bundleCompiledPages({ directory, browserMode, root, entry });
		const certificate = browserMode ? await compiledFixtureCertificate() : undefined;
		const startupStarted = performance.now();
		runtime = new Miniflare(
			convertV4MiniflareOptions({
				https: browserMode,
				resourcePersistencePath: join(directory, 'runtime-state'),
				workers: [
					{
						...common,
						name: 'pages',
						routes: ['pages.compiled.invalid/*', ...(browserMode ? ['127.0.0.1/*'] : [])],
						modules: browserMode ? browserModules : modules,
						d1Databases,
						durableObjects: {
							REALTIME_HUB: { className: 'RealtimeDurableObject', scriptName: 'realtime' }
						},
						...(browserMode
							? {
									assets: { directory: assetsPath, binding: 'ASSETS', run_worker_first: true },
									bindings: { POS_PRICE_SIGNING_KEY: randomUUID() }
								}
							: { serviceBindings: { ASSETS: 'assets' } })
					},
					{
						...common,
						name: 'realtime',
						scriptPath: doFile,
						modulesRoot: directory,
						durableObjects: { REALTIME_HUB: 'RealtimeDurableObject' }
					},
					{
						...common,
						name: 'assets',
						script: 'export default {fetch(){return new Response("Missing asset",{status:404})}};'
					},
					{
						...common,
						name: 'no-hub',
						routes: ['no-hub.compiled.invalid/*'],
						modules,
						d1Databases
					},
					{ ...common, name: 'no-db', routes: ['no-db.compiled.invalid/*'], modules }
				]
			})
		);
		const address = await runtime.ready;
		// Native HTTP owns rejected upgrade sockets; v5 SDK unexpected-response requests stay open.
		const wireResponse = async (worker, req, discardBody = false) => {
			const body = req.body ? await req.text() : undefined;
			return new Promise((resolveResponse, reject) => {
				const original = new URL(req.url);
				const headers = { ...Object.fromEntries(req.headers), Host: `${worker}.compiled.invalid` };
				if (headers.upgrade) {
					headers.Connection = 'Upgrade';
					headers['Sec-WebSocket-Key'] = 'dGhlIHNhbXBsZSBub25jZQ==';
					headers['Sec-WebSocket-Version'] = '13';
				}
				const outgoing = httpRequest(
					new URL(original.pathname + original.search, address),
					{
						method: req.method,
						headers,
						agent: false
					},
					(response) => {
						if (discardBody) {
							clearTimeout(timer);
							response.destroy();
							outgoing.destroy();
							reject(
								new Error(
									response.statusCode === 200
										? 'OWNED_LEDGER_RESPONSE_LOST'
										: 'Owned body fault requires committed200 response headers'
								)
							);
							return;
						}
						const chunks = [];
						response.on('data', (chunk) => chunks.push(chunk));
						response.on('error', (error) => {
							clearTimeout(timer);
							reject(error);
						});
						response.on('end', () => {
							clearTimeout(timer);
							resolveResponse({
								status: response.statusCode,
								headers: response.headers,
								body: Buffer.concat(chunks).toString('utf8')
							});
							outgoing.destroy();
						});
					}
				);
				const timer = setTimeout(
					() => outgoing.destroy(new Error('Owned HTTP response deadline')),
					5000
				);
				outgoing.on('error', (error) => {
					clearTimeout(timer);
					reject(error);
				});
				outgoing.on('upgrade', (_response, socket) => {
					clearTimeout(timer);
					socket.destroy();
					reject(new Error('Negative authorization unexpectedly upgraded'));
				});
				outgoing.end(body);
			});
		};
		const databases = {};
		const migrations = (await readdir('drizzle')).filter((file) => file.endsWith('.sql')).sort();
		for (const binding of Object.keys(d1Databases)) {
			const db = await runtime.getD1Database(binding, 'pages');
			databases[binding] = db;
			for (const file of migrations) {
				const queries = (await readFile(join('drizzle', file), 'utf8'))
					.split('--> statement-breakpoint')
					.map((sql) => sql.trim())
					.filter(Boolean);
				await db.batch(queries.map((sql) => db.prepare(sql)));
			}
		}
		const branches = {
			samarinda: 'DB_SAMARINDA_GROUP',
			balikpapan: 'DB_BALIKPAPAN_GROUP',
			berau: 'DB_BERAU_GROUP'
		};
		const credentials = {};
		for (const [branch, binding] of Object.entries(branches)) {
			const db = databases[binding],
				id = `owned-${branch}`,
				sid = `${branch}.${randomUUID()}`;
			credentials[branch] = sid;
			await db
				.prepare(
					"INSERT INTO profil(id,cabang_id,username,password,role)VALUES(?,?,?,'unusable-fixture-hash','pemilik')"
				)
				.bind(id, branch, id)
				.run();
			await db
				.prepare(
					'INSERT INTO auth_sessions(id,cabang_id,user_id,username,role,created_at,expires_at,unlocked_pages,unlock_expires_at)VALUES(?,?,?,?,?,?,?,?,?)'
				)
				.bind(sid, branch, id, 'stale-name', 'supervisor', NOW, Number.MAX_SAFE_INTEGER, '[]', 0)
				.run();
		}
		if (browserMode) {
			const password = await seedCompiledBrowser(databases.DB_SAMARINDA_GROUP);
			try {
				await runCompiledBrowser({
					address,
					password,
					startupStarted,
					certificate,
					kioskOnly: process.argv.includes('--kiosk-resilience'),
					offlineRecordsOnly: process.argv.includes('--offline-records')
				});
			} catch (error) {
				retainOwnedState = error.retainOwnedState === true;
				throw error;
			}
			await verifyBuiltSnapshot(resolve('.svelte-kit/cloudflare'), assetsSnapshot.hashes);
			console.log('COMPILED_BROWSER_BUILD ' + JSON.stringify(assetsSnapshot));
			// Native HTTP/WebSocket and real HTTPS browser callers own separate runtime selections.
			// Default --compiled still executes all eleven native cases; no gate is removed.
			return;
		}
		await compiledLedgerHttpTests({ wireResponse, WorkerRequest, databases, branches });
		const pages = await runtime.getWorker('pages');
		const request = (branch, sid = credentials[branch], upgrade = true, method = 'GET') =>
			new WorkerRequest(`https://compiled.invalid/api/realtime?branch=${branch}`, {
				method,
				headers: { Cookie: `zatiaras_sid=${sid}`, ...(upgrade ? { Upgrade: 'websocket' } : {}) }
			});
		const connect = async (branch) => {
			const response = await pages.fetch(request(branch));
			assert.equal(response.status, 101);
			assert.ok(response.webSocket);
			response.webSocket.accept();
			sockets.push(response.webSocket);
			return response.webSocket;
		};
		await compiledRealtimeTests({
			pages,
			WorkerRequest,
			credentials,
			databases,
			connect,
			runtime,
			wireResponse,
			request,
			sockets
		});
		await reportArtifactHashes({ modules, doSource, branches, migrations });
	} finally {
		const closures = await Promise.allSettled(
			sockets.map((socket) => closeSocket(socket, 'owned cleanup'))
		);
		console.log(
			'COMPILED_CLEANUP close acknowledgement failures=' +
				closures.filter((result) => result.status === 'rejected').length
		);
		await runtime?.dispose();
		console.log('COMPILED_CLEANUP runtime disposed');
		if (retainOwnedState) {
			console.log('COMPILED_CLEANUP browser stop unconfirmed; exact owned state retained');
		} else {
			await rm(directory, { recursive: true, force: true });
			console.log('COMPILED_CLEANUP owned state removed');
		}
		assert.equal(
			closures.filter((result) => result.status === 'rejected').length,
			0,
			'Every owned accepted socket must acknowledge close'
		);
	}
}

if (process.argv.includes('--compiled')) {
	await compiledTests();
} else {
	await sourceTests();
}
