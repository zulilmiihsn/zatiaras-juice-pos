import { createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { getRequest, setResponse } from '@sveltejs/kit/node';
import { chromium, expect } from '@playwright/test';

async function startBrowserOrigin(resolveBackend) {
	const { Server } = await import('../../.svelte-kit/output/server/index.js');
	const { manifest } = await import('../../.svelte-kit/cloudflare-tmp/manifest.js');
	const assets = resolve('.svelte-kit/cloudflare');
	const createApp = async () => {
		const app = new Server(manifest);
		await app.init({ env: {}, read: (path) => readFile(resolve(assets, path)) });
		return app;
	};
	const respond = await resolveBackend(createApp);
	const errors = [];
	const server = createServer(async (incoming, outgoing) => {
		try {
			const base = `http://localhost:${server.address().port}`;
			const request = await getRequest({ base, request: incoming });
			const path = new URL(request.url).pathname;
			const shell = ['/pos', '/pos/bayar', '/offline', '/antrean'].includes(path);
			const assetPath = shell ? path + '.html' : path;
			const asset = resolve(assets, '.' + assetPath);
			if (
				request.method === 'GET' &&
				asset.startsWith(assets + sep) &&
				(shell ||
					/^\/(?:_app|img|pos|antrean|screenshots)\//.test(path) ||
					['/sw.js', '/registerSW.js', '/manifest.webmanifest'].includes(path))
			) {
				const mime = /^.*\.js$/.test(assetPath)
					? 'text/javascript'
					: assetPath.endsWith('.css')
						? 'text/css'
						: assetPath.endsWith('.html')
							? 'text/html'
							: assetPath.endsWith('.json')
								? 'application/json'
								: 'application/octet-stream';
				try {
					const bytes = await readFile(asset);
					return await setResponse(
						outgoing,
						new Response(bytes, { headers: { 'content-type': mime } })
					);
				} catch (error) {
					if (error.code !== 'ENOENT') throw error;
				}
			}
			await setResponse(outgoing, await respond(request));
		} catch (error) {
			errors.push(error);
			outgoing.writeHead(500).end();
		}
	});
	server.listen(0, 'localhost');
	await once(server, 'listening');
	return {
		origin: `http://localhost:${server.address().port}`,
		errors,
		stop: () =>
			new Promise((resolveClose) => {
				server.close(resolveClose);
				server.closeAllConnections();
			})
	};
}

function backendOptions(branch, db, bridge, quota) {
	return {
		getClientAddress: () => '127.0.0.1',
		platform: {
			env: {
				KIOSK_PRODUCTION_PILOT: branch,
				REALTIME_HUB: {
					idFromName: (name) => name,
					get: (name) => ({
						fetch: async (req) => {
							const path = new URL(req.url).pathname;
							if (path === '/rate-limit') return Response.json({ allowed: true });
							if (name !== `cashier:${branch}`) return new Response(null, { status: 404 });
							return bridge(path, await req.json());
						}
					})
				},
				[`DB_${branch.toUpperCase()}_GROUP`]: !quota
					? db
					: {
							prepare: (sql) => {
								if (quota === 'read' || quota === 'both' || !/^\s*SELECT\b/i.test(sql))
									throw new Error(
										`D1_ERROR: daily ${quota === 'both' ? 'read' : quota} limit exceeded`
									);
								return db.prepare(sql);
							}
						}
			}
		}
	};
}

async function loginFromBrowser(page, origin, { branch, username, password }) {
	await page.goto(origin + '/login');
	await expect(page.locator('form[data-hydrated="true"]')).toBeVisible();
	await page.getByLabel('Pilih Cabang').selectOption(branch);
	await page.getByPlaceholder('Masukkan username').fill(username);
	await page.getByPlaceholder('Masukkan password').fill(password);
	const loginResponse = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === '/api/veriflogin' &&
			response.request().method() === 'POST'
	);
	await page.getByRole('button', { name: 'Masuk', exact: true }).click();
	const response = await loginResponse;
	expect(response.ok(), `${branch}: login HTTP ${response.status()}`).toBe(true);
}

export async function exerciseKioskBrowser({
	db,
	branch,
	quota,
	bridge,
	password,
	username,
	rollback = false
}) {
	let outage = false;
	const { origin, errors, stop } = await startBrowserOrigin(async (createApp) => {
		const app = await createApp();
		return (request) =>
			app.respond(request, backendOptions(branch, db, bridge, outage ? quota : null));
	});
	let browser;
	try {
		browser = await chromium.launch();
		if (rollback) {
			const page = await browser.newPage({ serviceWorkers: 'block' });
			await page.goto(origin + '/login');
			await expect(page.locator('form[data-hydrated="true"]')).toBeVisible();
			await page.getByLabel('Pilih Cabang').selectOption(branch);
			await page.getByPlaceholder('Masukkan username').fill(username);
			await page.getByPlaceholder('Masukkan password').fill(password);
			await page.getByRole('button', { name: 'Masuk', exact: true }).click();
			await expect(page).toHaveURL(origin + '/');
			expect((await page.request.get(origin + '/api/pos/kiosk')).status()).toBe(401);
			let mode = { shift: 'closed', pending: 2, paused: false };
			await page.route('**/api/perangkat-kasir', (route) =>
				route.request().method() === 'GET' ? route.fulfill({ json: mode }) : route.continue()
			);
			await page.goto(origin + '/pengaturan');
			const card = page.getByRole('region', { name: 'Mode cadangan kasir' });
			await expect(card.getByText('Aktif', { exact: true })).toBeVisible();
			await expect(card.getByText('Tutup', { exact: true })).toBeVisible();
			await expect(card.getByText('2', { exact: true })).toBeVisible();
			await expect(card.getByRole('button', { name: 'Aktifkan mode cadangan' })).toHaveCount(0);
			const refresh = card.getByRole('button', { name: 'Periksa status', exact: true });
			mode = { shift: 'uninitialized', pending: 0, paused: false };
			await refresh.click();
			await expect(card.getByRole('button', { name: 'Aktifkan mode cadangan' })).toBeDisabled();
			mode = { shift: 'closed', pending: 0, paused: true };
			await refresh.click();
			await expect(card.getByText('Dijeda', { exact: true })).toBeVisible();
			await expect(card.getByRole('button', { name: 'Aktifkan mode cadangan' })).toHaveCount(0);
			await expect(page.getByRole('button', { name: 'Daftarkan HP ini' })).toHaveCount(0);
			await card.getByText('Pemeliharaan', { exact: true }).click();
			await expect(card.getByRole('button', { name: 'Perbarui katalog kios' })).toBeVisible();
			await expect(page.getByRole('button', { name: 'Kembali ke kasir lama' })).toHaveCount(0);
			const csrf = await page.request.get(origin + '/api/csrf');
			expect(csrf.ok()).toBe(true);
			const response = await page.request.patch(origin + '/api/perangkat-kasir', {
				headers: { origin, 'x-csrf-token': (await csrf.json()).token },
				data: { confirm: `rollback-${branch}-production` }
			});
			expect(response.ok(), `${branch}: ${await response.text()} ${errors.join('; ')}`).toBe(true);
			return;
		}
		const login = async (page) => {
			await loginFromBrowser(page, origin, { branch, username, password });
			await expect(page).toHaveURL(/\/operasional$/);
		};
		const pages = await Promise.all(
			[0, 1].map(async (index) => {
				const context = await browser.newContext({
					serviceWorkers: index === 0 ? 'allow' : 'block'
				});
				await context.addInitScript(() => {
					window.print = () => document.body.setAttribute('data-print-called', 'true');
					// Run the optional layout work in this test rather than relying on browser idle timing.
					window.requestIdleCallback = (run) =>
						window.setTimeout(() => run({ didTimeout: true, timeRemaining: () => 0 }), 0);
				});
				const page = await context.newPage();
				const catalogRequests = [];
				page.on('request', (request) => {
					const path = new URL(request.url()).pathname;
					if (['/api/produk', '/api/kategori', '/api/tambahan'].includes(path))
						catalogRequests.push(path);
				});
				await login(page);
				await page.goto(origin + '/operasional', { waitUntil: 'networkidle' });
				await expect(page.locator('main[data-hydrated="true"]')).toBeVisible();
				await page.evaluate(() => window.dispatchEvent(new Event('online')));
				await page.waitForLoadState('networkidle');
				expect(catalogRequests, 'Login and scoped kiosk must not request the web catalog').toEqual(
					[]
				);
				const cookie = (await context.cookies()).find(
					({ name }) => name === `zatiaras_kiosk_${branch}`
				);
				expect(cookie?.httpOnly).toBe(true);
				await expect(page.locator('main[data-hydrated="true"]')).toBeVisible();
				await page.getByRole('button', { name: 'Keluar', exact: true }).click();
				await expect(page).toHaveURL(/\/login$/);
				return page;
			})
		);
		outage = true;
		await Promise.all(pages.map(login));
		await pages[0].getByLabel(/Modal awal/).fill('100000');
		await pages[0].getByLabel('PIN toko').fill('9876');
		const opened = pages[0].waitForResponse(
			(response) =>
				response.request().method() === 'POST' &&
				new URL(response.url()).pathname === '/operasional'
		);
		expect(
			await pages[0]
				.locator('form')
				.first()
				.evaluate((form) => ({ valid: form.checkValidity(), action: form.action }))
		).toEqual({ valid: true, action: origin + '/operasional?/open' });
		await pages[0].getByRole('button', { name: 'Buka Toko', exact: true }).click();
		const openResponse = await opened;
		expect(
			openResponse.ok(),
			`Open status ${openResponse.status()} ${errors.map((error) => String(error)).join('; ')}`
		).toBe(true);
		await expect(pages[0].getByText(/Kios sudah buka/)).toBeVisible();
		await pages[1].reload();
		const endpoint = origin + '/api/pos/kiosk';
		const bootstrap = await pages[0].request.get(endpoint);
		expect(bootstrap.status()).toBe(200);
		expect(bootstrap.headers()['cache-control']).toContain('no-store');
		const session = await bootstrap.json();
		expect(session).toMatchObject({
			branch,
			userId: expect.any(String),
			shiftStatus: { state: 'open' }
		});
		expect(session.products).toEqual(
			expect.arrayContaining([expect.objectContaining({ id: 'juice' })])
		);
		const buy = async (page) => {
			await expect(page.locator('main[data-hydrated="true"]')).toBeVisible();
			await page.getByLabel('Produk 1').selectOption('juice');
			await page.getByLabel(/Uang diterima/).fill('12000');
			await page.getByRole('button', { name: 'Catat Pembayaran' }).click();
		};
		const restarted = pages[0].context();
		await pages[0].goto(origin + '/pos');
		await expect(pages[0].getByRole('heading', { name: 'Kasir', exact: true })).toBeVisible();
		await expect(pages[0].getByText('Siap jualan tanpa internet', { exact: true })).toBeVisible({
			timeout: 20_000
		});
		const posPage = pages[0];
		await posPage.getByLabel('Produk 1').selectOption('juice');
		await posPage.getByLabel(/Uang diterima/).fill('12000');
		await restarted.setOffline(true);
		await expect(posPage.getByText(/Tanpa koneksi/)).toBeVisible();
		await expect(posPage.getByLabel('Produk 1')).toHaveValue('juice');
		await expect(posPage.getByLabel(/Uang diterima/)).toHaveValue('12000');
		await expect(posPage.getByRole('button', { name: 'Tutup Toko', exact: true })).toBeDisabled();
		await restarted.setOffline(false);
		await expect(posPage.getByRole('button', { name: 'Tutup Toko', exact: true })).toBeEnabled({
			timeout: 20_000
		});
		await expect(posPage.getByLabel('Produk 1')).toHaveValue('juice');
		await expect(posPage.getByLabel(/Uang diterima/)).toHaveValue('12000');
		await restarted.setOffline(true);
		await pages[0].close();
		pages[0] = await restarted.newPage();
		const offlinePage = await pages[0].goto(origin + '/pos');
		expect(offlinePage.fromServiceWorker()).toBe(true);
		await expect(pages[0].getByText(/Tanpa koneksi/)).toBeVisible();
		const savedSnapshot = await pages[0].evaluate(() => {
			const key = 'zatiaras_kasir_snapshot_v1';
			const original = localStorage.getItem(key);
			const expired = JSON.parse(original);
			expired.session.catalogExpiresAt = 1;
			localStorage.setItem(key, JSON.stringify(expired));
			return original;
		});
		await pages[0].close();
		pages[0] = await restarted.newPage();
		expect((await pages[0].goto(origin + '/pos')).fromServiceWorker()).toBe(true);
		await expect(pages[0].getByText(/Sesi, shift, atau katalog belum siap/)).toBeVisible();
		await expect(pages[0].getByRole('button', { name: 'Catat Pembayaran' })).toHaveCount(0);
		await pages[0].evaluate(
			(snapshot) => localStorage.setItem('zatiaras_kasir_snapshot_v1', snapshot),
			savedSnapshot
		);
		await pages[0].close();
		pages[0] = await restarted.newPage();
		expect((await pages[0].goto(origin + '/pos')).fromServiceWorker()).toBe(true);
		await expect(pages[0].getByText(/Tanpa koneksi/)).toBeVisible();
		await expect(pages[0].getByRole('button', { name: 'Tutup Toko', exact: true })).toBeDisabled();
		await pages[0].evaluate(() => {
			const original = IDBDatabase.prototype.transaction;
			IDBDatabase.prototype.transaction = function (...args) {
				if (this.name === 'zatiaras-pending-transactions-v2' && args[1] === 'readwrite') {
					IDBDatabase.prototype.transaction = original;
					throw new DOMException('Test storage quota', 'QuotaExceededError');
				}
				return original.apply(this, args);
			};
		});
		await buy(pages[0]);
		await expect(pages[0].getByText(/Gagal menyimpan di HP/)).toBeVisible();
		await expect(pages[0].getByText('Tersimpan di HP, belum masuk laporan.')).toHaveCount(0);
		await pages[0].getByRole('button', { name: 'Catat Pembayaran' }).click();
		await expect(pages[0].getByText('Tersimpan di HP, belum masuk laporan.')).toBeVisible();
		await expect(pages[0].getByRole('region', { name: 'Struk kios' })).toHaveCount(0);
		await pages[0].close();
		await restarted.setOffline(false);
		pages[0] = await restarted.newPage();
		await pages[0].goto(origin + '/pos');
		await buy(pages[1]);
		const orderNumbers = await Promise.all(
			pages.map(async (page) => {
				const receipt = page.getByRole('region', { name: 'Struk kios' });
				await expect(receipt).toContainText('Kembalian: Rp2.000');
				await expect(page.locator('main[data-hydrated="true"]')).toBeVisible();
				await receipt.getByRole('button', { name: 'Cetak Struk' }).click();
				await expect(page.locator('body')).toHaveAttribute('data-print-called', 'true');
				return (await receipt.getByText(/Nomor pesanan:/).textContent()).trim();
			})
		);
		expect(new Set(orderNumbers).size).toBe(2);
		const csrf = (await (await pages[0].request.get(origin + '/api/csrf')).json()).token;
		const receipt = pages[0].getByRole('region', { name: 'Struk kios' });
		const id = (await receipt.getByText(/^ID:/).textContent()).slice(4).trim();
		const data = {
			id,
			shiftId: session.shiftStatus.id,
			payment: 'tunai',
			cash: 12000,
			lines: [{ productId: 'juice', qty: 1, unitPrice: 10000, portion: 'reguler', addOnIds: [] }]
		};
		const send = (sale, overrides = {}, protect = true) =>
			pages[0].request.post(endpoint, {
				headers: protect ? { 'x-csrf-token': csrf } : {},
				data: { expectedBranch: branch, expectedUserId: session.userId, sale, ...overrides }
			});
		expect((await send(data, {}, false)).status()).toBe(403);
		expect(
			(await send(data, { expectedBranch: branch === 'berau' ? 'samarinda' : 'berau' })).status()
		).toBe(409);
		expect((await send(data, { expectedUserId: 'different-cashier' })).status()).toBe(409);
		expect((await send({ ...data, cash: 13000 })).status()).toBe(409);
		expect(
			(await send({ ...data, id: 'stale-shift-sale', shiftId: 'different-shift' })).status()
		).toBe(409);
		const replay = await send(data);
		expect(replay.status()).toBe(200);
		expect(await replay.json()).toMatchObject({
			receiptId: id,
			orderNumber: Number(orderNumbers[0].split(':')[1]),
			receipt: { total_amount: 10000, change: 2000 }
		});
		const noSession = await browser.newPage();
		try {
			expect((await noSession.request.get(endpoint)).status()).toBe(401);
		} finally {
			await noSession.context().close();
		}
		await restarted.setOffline(true);
		await buy(pages[0]);
		await expect(pages[0].getByText('Tersimpan di HP, belum masuk laporan.')).toBeVisible();
		await pages[1].getByRole('checkbox', { name: /menutup shift/ }).check();
		await pages[1].getByLabel('PIN toko').fill('9876');
		await pages[1].getByRole('button', { name: 'Tutup Toko', exact: true }).click();
		await expect(pages[1].getByText(/Shift ditutup/)).toBeVisible();
		await restarted.setOffline(false);
		await expect(pages[0].getByText(/Perlu diperiksa.*Shift aktif sudah berubah/)).toBeVisible();
		await pages[0].reload();
		await expect(pages[0].getByText(/Perlu diperiksa.*Shift aktif sudah berubah/)).toBeVisible();
		expect(errors).toEqual([]);
	} finally {
		try {
			await browser?.close();
		} finally {
			await stop();
		}
	}
}

// Test-only gateway. No account, remote target, or production routing decisions.
export async function exerciseBranchOrigin({ backends, password, username, setQuota, verify }) {
	const secret = randomBytes(32);
	const signedRoute = (branch) =>
		branch + '.' + createHmac('sha256', secret).update(branch).digest('base64url');
	const unavailable = 'samarinda';
	const healthy = ['balikpapan', 'berau'];
	let quota = null;
	const { origin, errors, stop } = await startBrowserOrigin(async (createApp) => {
		const publicApp = await createApp();
		const apps = new Map();
		for (const branch of backends.keys()) apps.set(branch, await createApp());
		return async (request) => {
			const { pathname } = new URL(request.url);
			const login = request.method === 'POST' && pathname === '/api/veriflogin';
			if (request.method === 'GET' && ['/login', '/api/csrf'].includes(pathname))
				return publicApp.respond(request, { getClientAddress: () => '127.0.0.1' });
			const route = request.headers.get('cookie')?.match(/(?:^|;\s*)fixture_route=([^;]+)/)?.[1];
			const branch = login
				? (
						await request
							.clone()
							.json()
							.catch(() => null)
					)?.branch
				: route?.split('.')[0];
			const app = apps.get(branch);
			if (!app || (!login && route !== signedRoute(branch)))
				return new Response(null, { status: login ? 400 : 401 });
			const { db, bridge } = backends.get(branch);
			const result = await app.respond(
				request,
				backendOptions(branch, db, bridge, branch === unavailable ? quota : null)
			);
			if (!login || !result.ok || (await result.clone().json()).success !== true) return result;
			const response = new Response(result.body, result);
			response.headers.append(
				'Set-Cookie',
				'fixture_route=' + signedRoute(branch) + '; Path=/; HttpOnly; SameSite=Strict'
			);
			return response;
		};
	});

	let browser;
	try {
		browser = await chromium.launch();
		for (const fault of ['read', 'write', 'both']) {
			console.log(`branch-origin: injecting ${fault} quota failure in Samarinda`);
			quota = fault;
			await setQuota(unavailable, fault);
			const cold = await browser.newContext({ serviceWorkers: 'block' });
			try {
				const csrf = await cold.request.get(origin + '/api/csrf', { timeout: 8000 });
				const headers = { origin, 'x-csrf-token': (await csrf.json()).token };
				const auth = (branch) =>
					cold.request.post(origin + '/api/veriflogin', {
						headers,
						timeout: 10000,
						data: { branch, username, password }
					});
				expect((await auth('invalid')).status()).toBe(400);
				expect((await auth(unavailable)).status()).toBe(503);
				expect((await cold.cookies()).some(({ name }) => name === 'fixture_route')).toBe(false);
				await cold.addCookies([
					{ name: 'fixture_route', value: 'balikpapan.invalid', url: origin }
				]);
				expect((await cold.request.get(origin + '/operasional')).status()).toBe(401);
			} finally {
				await cold.close();
			}
			await Promise.all(
				healthy.map(async (branch) => {
					const context = await browser.newContext({ serviceWorkers: 'block' });
					try {
						await context.addInitScript(() => {
							window.print = () => document.body.setAttribute('data-print-called', 'true');
						});
						const page = await context.newPage();
						await loginFromBrowser(page, origin, { branch, username, password });
						await expect(page).toHaveURL(origin + '/operasional');
						await expect(
							page.getByText(
								'kasir berhasil masuk untuk cabang ' + branch + ' dengan HP terdaftar.'
							)
						).toBeVisible();
						await page.getByLabel(/Modal awal/).fill('100000');
						await page.getByLabel('PIN toko').fill('9876');
						await page.getByRole('button', { name: 'Buka Toko', exact: true }).click();
						await expect(page.getByText(/Kios sudah buka/)).toBeVisible();
						await expect(page.locator('main[data-hydrated="true"]')).toBeVisible();
						await page.getByLabel('Produk 1').selectOption('juice');
						await page.getByLabel(/Uang diterima/).fill('10000');
						await page.getByRole('button', { name: 'Catat Pembayaran' }).click();
						const receipt = page.getByRole('region', { name: 'Struk kios' });
						await expect(receipt).toContainText('Total: Rp10.000');
						await expect(page.locator('main[data-hydrated="true"]')).toBeVisible();
						await receipt.getByRole('button', { name: 'Cetak Struk' }).click();
						await expect(page.locator('body')).toHaveAttribute('data-print-called', 'true');
						await page.getByRole('checkbox', { name: /menutup shift/ }).check();
						await page.getByLabel('PIN toko').fill('9876');
						await page.getByRole('button', { name: 'Tutup Toko', exact: true }).click();
						await expect(page.getByText(/Shift ditutup/)).toBeVisible();
					} finally {
						await context.close();
					}
				})
			);
			await verify(healthy);
			console.log(`branch-origin: verified healthy branches with Samarinda ${fault} quota failure`);
		}
		expect(errors).toEqual([]);
	} finally {
		try {
			await browser?.close();
		} finally {
			await stop();
		}
	}
}
