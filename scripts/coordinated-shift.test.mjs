// Local workerd and disposable D1 only. No deployment credentials or network service.
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'vite';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import {
	verifyBranchRollback,
	verifyBranchOriginIsolation
} from './fixtures/coordinated-shift/branch-rollback.mjs';
import { verifyOwnerCatalog, verifyWebOrder } from './fixtures/coordinated-shift/web-order.mjs';
import {
	verifyCatalogRenewal,
	verifyProjectionBacklog
} from './fixtures/coordinated-shift/projection.mjs';
import {
	verifyQuotaRecovery,
	verifyRestoredArchive,
	verifyActivation
} from './fixtures/coordinated-shift/quota-recovery.mjs';
import {
	verifyOwnerDevice,
	verifyDeviceSessions
} from './fixtures/coordinated-shift/device-session.mjs';
import {
	verifyClosingAndProjection,
	verifyCartReview,
	verifySaleRecording
} from './fixtures/coordinated-shift/device-sales.mjs';
import { verifyCatatLedger } from './fixtures/coordinated-shift/ledger.mjs';
import { verifyOfflineReplacement } from './fixtures/coordinated-shift/offline-replacement.mjs';

const branchOrigin = process.argv.includes('--branch-origin');
const dir = await mkdtemp(join(tmpdir(), 'shift-workerd-'));
let runtime;
try {
	await build({
		configFile: false,
		logLevel: 'warn',
		resolve: { alias: { $lib: resolve('src/lib') } },
		build: {
			lib: {
				entry: resolve('scripts/fixtures/shift-worker.ts'),
				formats: ['es'],
				fileName: () => 'worker.mjs'
			},
			rolldownOptions: { external: ['node:crypto'] },
			outDir: dir,
			copyPublicDir: false
		}
	});
	runtime = new Miniflare(
		convertV4MiniflareOptions({
			modules: true,
			scriptPath: join(dir, 'worker.mjs'),
			modulesRoot: dir,
			compatibilityDate: '2026-06-29',
			compatibilityFlags: ['nodejs_compat'],
			d1Databases: {
				DB_SAMARINDA_GROUP: 'kiosk-test-samarinda',
				DB_BALIKPAPAN_GROUP: 'kiosk-test-balikpapan',
				DB_BERAU_GROUP: 'kiosk-test-berau'
			},
			resourcePersistencePath: join(dir, 'state'),
			durableObjects: { SHIFT: { className: 'ShiftFixture', useSQLite: true } }
		})
	);
	const address = await runtime.ready;
	// Fresh loopback sockets avoid reusing idle undici keep-alive connections closed by workerd during browser pauses.
	const dispatchPost = (targetPath, payload) =>
		new Promise((resolveResponse, reject) => {
			const body = Buffer.from(JSON.stringify(payload));
			const outgoing = httpRequest(
				new URL(targetPath, address),
				{
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						'content-length': String(body.byteLength)
					},
					agent: false
				},
				(incoming) => {
					const chunks = [];
					incoming.on('data', (chunk) => chunks.push(chunk));
					incoming.on('error', reject);
					incoming.on('end', () => {
						const responseHeaders = new Headers();
						for (const [key, value] of Object.entries(incoming.headers)) {
							if (Array.isArray(value)) {
								for (const item of value) responseHeaders.append(key, item);
							} else if (typeof value === 'string') {
								responseHeaders.set(key, value);
							}
						}
						resolveResponse(
							new Response(Buffer.concat(chunks), {
								status: incoming.statusCode ?? 500,
								headers: responseHeaders
							})
						);
						outgoing.destroy();
					});
				}
			);
			outgoing.on('error', reject);
			outgoing.end(body);
		});
	const send = async (branch, action, input, scope = '') => {
		const res = await dispatchPost(`/${branch}/${action}${scope}`, input);
		const body = await res.json();
		assert.equal(res.status, body?.ok === false ? 401 : action === 'device/enroll' ? 201 : 200);
		return body;
	};
	const post = send;
	const initDb = async (branch) => {
		const db = await runtime.getD1Database(`DB_${branch.toUpperCase()}_GROUP`);
		for (const name of (await readdir('drizzle')).filter((name) => name.endsWith('.sql')).sort()) {
			const statements = (await readFile(join('drizzle', name), 'utf8'))
				.split('--> statement-breakpoint')
				.map((sql) => sql.trim())
				.filter(Boolean);
			await db.batch(statements.map((sql) => db.prepare(sql)));
		}
		return db;
	};
	const { hash } = await import('bcryptjs');
	const password = crypto.randomUUID();
	const profile = {
		userId: 'user-1',
		username: 'kasir',
		role: 'kasir',
		credentialVersion: '2026-01-01T00:00:00.000Z',
		verifier: await hash(password, 4)
	};
	const { device1, s1, opened, device2, s2, check, open, login } = await verifyDeviceSessions({
		post,
		profile,
		password
	});
	const { cartCheckout, sales, deviceSession, catalog, close, sendSale, sale, checkout } =
		await verifySaleRecording({ post, device1, s1, opened, device2, s2 });
	const { salesSummary } = await verifyCartReview({
		post,
		cartCheckout,
		sales,
		deviceSession,
		catalog,
		check,
		device2,
		s2
	});
	await verifyClosingAndProjection({
		close,
		device2,
		s2,
		opened,
		salesSummary,
		post,
		check,
		open,
		sendSale,
		sale,
		login,
		device1,
		checkout
	});
	await verifyOwnerDevice({ post, profile, password, device1, check });
	const backends = new Map();
	for (const branch of ['balikpapan', 'samarinda', 'berau']) {
		const db = await initDb(branch);
		backends.set(branch, {
			db,
			bridge: (path, body) =>
				runtime.dispatchFetch(new URL(`/${branch}${path}?recovery`, address), {
					method: 'POST',
					body: JSON.stringify(body)
				})
		});
		const post = (branch, action, input) => send(branch, action, input, '?recovery');
		for (const [index, quota] of ['read', 'write'].entries()) {
			if (index === 0) {
				await verifyActivation({ db, branch, post });
			}
			if (index === 0) {
				await verifyRestoredArchive({ db, branch, backends, post });
			}
			const racikBrowser = process.argv.includes('--racik-browser') && branch === 'berau';
			const testBrowser = process.argv.includes('--browser') || (racikBrowser && quota === 'read');
			await post(branch, 'quota', quota);
			if (index === 0 && (branchOrigin || process.argv.includes('--browser') || racikBrowser))
				await db
					.prepare(
						`INSERT INTO profil(id,cabang_id,username,password,role) VALUES (?, '${branch}', ?, ?, 'kasir')`
					)
					.bind(profile.userId, profile.username, profile.verifier)
					.run();
			if (testBrowser) {
				const { exerciseKioskBrowser } = await import('./fixtures/kiosk-browser.mjs');
				await exerciseKioskBrowser({
					db,
					branch,
					quota,
					password,
					username: profile.username,
					bridge: (path, body) => dispatchPost(`/${branch}${path}?recovery`, body)
				});
			} else {
				const devices = await Promise.all([
					post(branch, 'device/enroll', profile),
					post(branch, 'device/enroll', profile)
				]);
				const sessions = await Promise.all(
					devices.map((device) =>
						post(branch, 'device/login', {
							token: device.token,
							username: profile.username,
							password
						})
					)
				);
				assert.ok(sessions.every((session) => session.ok));
				const fields = (i) => ({ branch, token: devices[i].token, sid: sessions[i].sid });
				assert.equal((await post(branch, 'device/session', fields(0))).pinRequired, true);
				assert.equal(
					(
						await post(branch, 'device/shift-open', {
							...fields(0),
							id: `shift-${quota}`,
							openingCash: 100000,
							pin: '0000'
						})
					).status,
					'policy-blocked'
				);
				const shift = (
					await post(branch, 'device/shift-open', {
						...fields(0),
						id: `shift-${quota}`,
						openingCash: 100000,
						pin: '9876'
					})
				).shift;
				const sales = await Promise.all(
					[0, 1].map((i) =>
						post(branch, 'device/sale', {
							...fields(i),
							id: `sale-${quota}-${i}`,
							shiftId: shift.id,
							productId: 'juice',
							qty: 1,
							unitPrice: 10000,
							payment: 'tunai',
							cash: 12000
						})
					)
				);
				assert.ok(
					sales.every((sale) => sale.status === 'recorded' && sale.receipt.change === 2000)
				);
				assert.equal(new Set(sales.map((sale) => sale.orderNumber)).size, 2);
				assert.equal(
					(await post(branch, 'device/shift-close', { ...fields(0), id: shift.id, pin: '9876' }))
						.status,
					'closed'
				);
			}
			await verifyQuotaRecovery({ post, branch, db, testBrowser, quota, index });
		}
		const { fields } = await verifyProjectionBacklog({ post, branch, profile, password, db });
		await verifyCatalogRenewal({ db, branch, post });
		await verifyCatatLedger(db, branch, post, dispatchPost, fields, profile, password);
		if (branch === 'berau')
			await verifyOfflineReplacement(db, branch, post, dispatchPost, fields, profile.userId);
		if (branch === 'samarinda') {
			await verifyWebOrder({ dispatchPost, branch, post, fields, db });

			await verifyOwnerCatalog({ dispatchPost, branch, db });
		}
	}
	const recovery = (branch, action, input) => send(branch, action, input, '?recovery');
	if (branchOrigin) {
		await verifyBranchOriginIsolation({ backends, password, profile, recovery });
	}
	await verifyBranchRollback({ backends, recovery, profile, password, dispatchPost });
	console.log('coordinated-shift: quota recovery and rollback verified on local workerd');
} finally {
	try {
		await runtime?.dispose();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
