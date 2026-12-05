import { createHmac, randomBytes, randomUUID } from 'node:crypto';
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
			if (path === '/pos' || path === '/pos/bayar') {
				// Pages serves these prerendered shells; the SvelteKit server manifest omits them.
				return await setResponse(
					outgoing,
					new Response(await readFile(resolve(assets, '.' + path + '.html')), {
						headers: { 'content-type': 'text/html; charset=utf-8' }
					})
				);
			}
			const asset = resolve(assets, '.' + path);
			if (path.startsWith('/_app/') && asset.startsWith(assets + sep)) {
				const mime = path.endsWith('.js')
					? 'text/javascript'
					: path.endsWith('.css')
						? 'text/css'
						: 'application/octet-stream';
				return await setResponse(
					outgoing,
					new Response(await readFile(asset), { headers: { 'content-type': mime } })
				);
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
							if (path === '/connect')
								return new Response('Expected WebSocket upgrade', { status: 426 });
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
			let mode = { shift: 'closed', pending: 2, paused: false };
			let reads = 0;
			await page.route('**/api/perangkat-kasir', (route) => {
				if (route.request().method() !== 'GET') return route.continue();
				reads++;
				return route.fulfill({ json: mode });
			});
			await page.goto(origin + '/pengaturan');
			const summary = page.locator('summary').filter({ hasText: 'Status dan sinkron kasir' });
			await expect(summary).toHaveCount(0);
			await page.getByRole('link', { name: 'Kelola usaha' }).click();
			const panel = page.locator('details').filter({ has: summary });
			const catalog = panel.getByRole('button', { name: 'Perbarui katalog kasir' });
			const activate = panel.getByRole('button', { name: 'Siapkan kasir cabang' });
			const refresh = panel.getByRole('button', { name: 'Periksa status', exact: true });
			await expect(summary).toBeVisible();
			await expect(catalog).toBeHidden();
			expect(reads).toBe(0);
			await summary.click();
			await expect(panel.locator('dt')).toHaveText(['Status toko', 'Menunggu sinkron']);
			await expect(panel.locator('dd')).toHaveText(['Tutup', '2']);
			await expect(activate).toHaveCount(0);
			mode = { shift: 'uninitialized', pending: 0, paused: false };
			await refresh.click();
			await expect(activate).toBeDisabled();
			mode = { shift: 'closed', pending: 0, paused: true };
			await refresh.click();
			await expect(panel.getByText('Kasir sedang dijeda.')).toBeVisible();
			await expect(activate).toHaveCount(0);
			await expect(page.getByRole('button', { name: 'Daftarkan HP ini' })).toHaveCount(0);
			await expect(catalog).toBeVisible();
			await expect(page.getByRole('button', { name: 'Kembali ke kasir lama' })).toHaveCount(0);
			const csrf = await page.request.get(origin + '/api/csrf');
			expect(csrf.ok()).toBe(true);
			const response = await page.request.patch(origin + '/api/perangkat-kasir', {
				headers: { origin, 'x-csrf-token': (await csrf.json()).token },
				data: { confirm: `rollback-${branch}-production` }
			});
			expect(response.ok(), `${branch}: ${await response.text()} ${errors.join('; ')}`).toBe(true);
			expect(errors).toEqual([]);
			return;
		}
		const login = async (page) => {
			await loginFromBrowser(page, origin, { branch, username, password });
			await expect(page).toHaveURL(/\/pos$/);
			await expect(page.getByRole('main', { name: 'Kasir POS' })).toBeVisible();
			const catalogRequests = [];
			const captureCatalog = (request) => {
				const path = new URL(request.url()).pathname;
				if (['/api/produk', '/api/kategori', '/api/tambahan'].includes(path))
					catalogRequests.push(path);
			};
			page.on('request', captureCatalog);
			await page.evaluate(() => window.dispatchEvent(new Event('online')));
			await page.waitForLoadState('networkidle');
			page.off('request', captureCatalog);
			expect(catalogRequests, 'POS must not prefetch the web catalog on reconnect').toEqual([]);
			const report = () =>
				page.getByRole('navigation', { name: 'Navigasi utama' }).getByRole('link', {
					name: 'Laporan',
					exact: true
				});
			if (outage) {
				await expect(report()).toHaveCount(0);
			} else {
				await expect(report()).toBeVisible();
				await page.reload();
				await expect(report()).toBeVisible();
				await page.route('**/api/pos/kiosk', (route) => route.abort('failed'));
				await page.reload();
				await expect(
					page.getByText(/Sambungkan internet untuk memeriksa sesi kasir/)
				).toBeVisible();
				await expect(page.getByRole('main', { name: 'Kasir POS' })).toHaveCount(0);
				await page.unroute('**/api/pos/kiosk');
				await page.getByRole('button', { name: 'Coba lagi' }).click();
				await expect(report()).toBeVisible();
				await report().click();
				await expect(page).toHaveURL(/\/laporan$/);
			}
			const retired = await page.request.get(origin + '/operasional', { maxRedirects: 0 });
			expect(retired.status()).toBe(404);
			expect(retired.headers().location).toBeUndefined();
		};
		const cashierPage = async () => {
			const context = await browser.newContext({ serviceWorkers: 'block' });
			await context.addInitScript(() => {
				localStorage.setItem(
					'pos_printer_config',
					JSON.stringify({ method: 'bluetooth', printMode: 'text' })
				);
				const server = {
					connected: true,
					async connect() {
						return this;
					},
					async getPrimaryService() {
						return {
							getCharacteristics: async () => [
								{
									properties: { writeWithoutResponse: true },
									writeValueWithoutResponse: async (bytes) => {
										if (bytes.byteLength > 0) document.body.dataset.printCalled = 'true';
									}
								}
							]
						};
					}
				};
				Object.defineProperty(navigator, 'bluetooth', {
					value: { requestDevice: async () => ({ name: 'Printer uji', gatt: server }) }
				});
				// Run the optional layout work rather than relying on browser idle timing.
				window.requestIdleCallback = (run) =>
					window.setTimeout(() => run({ didTimeout: true, timeRemaining: () => 0 }), 0);
			});
			return context.newPage();
		};
		const pages = await Promise.all([cashierPage(), cashierPage()]);
		for (const page of pages) {
			await login(page);
			const { token } = await (await page.request.get(origin + '/api/csrf')).json();
			const logout = await page.request.post(origin + '/api/logout', {
				headers: { origin, 'x-csrf-token': token }
			});
			expect(logout.ok()).toBe(true);
			await page.evaluate(() => localStorage.removeItem('zatiaras_session'));
		}

		// The same enrolled devices must be able to log back in without D1.
		outage = true;
		await Promise.all(pages.map(login));
		for (const page of pages) {
			const cookie = (await page.context().cookies()).find(
				({ name }) => name === `zatiaras_kiosk_${branch}`
			);
			expect(cookie?.httpOnly).toBe(true);
		}
		const shiftId = randomUUID();
		// Prepare the shift through the same scoped API. The POS UI has no inline shift form.
		const changeShift = async (page, action) => {
			const cashier = await (await page.request.get(origin + '/api/pos/kiosk')).json();
			const { token } = await (await page.request.get(origin + '/api/csrf')).json();
			const response = await page.request.patch(origin + '/api/pos/kiosk', {
				headers: { origin, 'x-csrf-token': token },
				data: {
					action,
					id: shiftId,
					expectedBranch: branch,
					expectedUserId: cashier.userId,
					pin: '9876',
					...(action === 'open' ? { openingCash: 100000 } : { confirm: true })
				}
			});
			expect(response.ok(), `Shift ${action}: ${await response.text()}`).toBe(true);
		};
		await changeShift(pages[0], 'open');
		const opened = await (await pages[1].request.get(origin + '/api/pos/kiosk?shift=1')).json();
		expect(opened.shift).toMatchObject({ state: 'open', id: shiftId });
		const orderNumbers = await Promise.all(
			pages.map(async (page) => {
				await page.reload();
				await page.getByRole('button', { name: /(?:Pilih|Tambah) Jus/ }).click();
				await page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();
				await page.getByRole('button', { name: /^Bayar Rp/ }).click();
				await page.getByLabel('Nama Pelanggan').fill('Pembeli uji');
				await page.getByRole('button', { name: 'Tunai', exact: true }).click();
				await page.getByRole('button', { name: 'Konfirmasi & Proses Transaksi' }).click();
				await page.getByPlaceholder('0', { exact: true }).fill('12000');
				await page.getByRole('button', { name: 'Selesai', exact: true }).click();
				const receipt = page.getByRole('dialog', { name: 'Transaksi Berhasil' });
				await expect(receipt).toContainText('Rp 2.000');
				await receipt.getByRole('button', { name: 'Cetak Struk' }).click();
				await expect(page.locator('body')).toHaveAttribute('data-print-called', 'true');
				await expect(
					page.getByText('Perintah cetak terkirim. Periksa hasil pada printer.')
				).toBeVisible();
				return (await receipt.locator('[aria-label^="Nomor pesanan "]').textContent()).trim();
			})
		);
		expect(new Set(orderNumbers).size).toBe(2);
		await changeShift(pages[1], 'close');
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
				expect((await cold.request.get(origin + '/api/pos/kiosk')).status()).toBe(401);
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
						await expect(page).toHaveURL(origin + '/pos');
						const nav = page.getByRole('navigation', { name: 'Navigasi utama' });
						await expect(nav).toBeVisible();
						await expect(page.getByLabel('PIN toko')).toHaveCount(0);
						await expect(page.getByRole('link', { name: 'Periksa pembayaran' })).toHaveCount(0);
						await nav.getByRole('link', { name: 'Beranda', exact: true }).click();
						await expect(page).toHaveURL(origin + '/');
						await page.getByRole('button', { name: /Kios Tutup/ }).click();
						await expect(page.getByRole('dialog', { name: 'Verifikasi Aksi' })).toBeVisible();
						await page.keyboard.type('9876');
						const shiftModal = page.getByRole('dialog', { name: 'Modal status sesi toko' });
						await expect(shiftModal).toBeVisible();
						await expect(shiftModal.getByRole('button', { name: 'Lupa PIN?' })).toHaveCount(0);
						await shiftModal.locator('#modal-kas-input').fill('100000');
						await shiftModal.getByLabel('PIN toko').fill('0000');
						await shiftModal.getByRole('button', { name: 'Buka Toko Sekarang' }).click();
						await expect(shiftModal.getByText(/PIN buka toko belum terverifikasi/)).toBeVisible();
						await shiftModal.getByLabel('PIN toko').fill('9876');
						await shiftModal.getByRole('button', { name: 'Buka Toko Sekarang' }).click();
						await expect(page.getByRole('button', { name: /Kios Buka/ })).toBeVisible();
						await nav.getByRole('link', { name: 'Kasir', exact: true }).click();
						await expect(page).toHaveURL(origin + '/pos');
						await page.getByRole('button', { name: /(?:Pilih|Tambah) Jus/ }).click();
						await page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();
						await page.getByRole('button', { name: /^Bayar Rp/ }).click();
						await page.getByLabel('Nama Pelanggan').fill('Pembeli uji');
						await page.getByRole('button', { name: 'Tunai', exact: true }).click();
						await page.getByRole('button', { name: 'Konfirmasi & Proses Transaksi' }).click();
						await page.getByPlaceholder('0', { exact: true }).fill('10000');
						await page.getByRole('button', { name: 'Selesai', exact: true }).click();
						const receipt = page.getByRole('dialog', { name: 'Transaksi Berhasil' });
						await expect(receipt).toContainText('Rp 10.000');
						await expect(receipt.getByRole('button', { name: 'Cetak Struk' })).toBeVisible();
						await receipt.getByRole('button', { name: 'Kembali ke Kasir' }).click();
						await nav.getByRole('link', { name: 'Beranda', exact: true }).click();
						await page.getByRole('button', { name: /Kios Buka/ }).click();
						if (await page.getByRole('dialog', { name: 'Verifikasi Aksi' }).isVisible())
							await page.keyboard.type('9876');
						await shiftModal.getByLabel('PIN toko').fill('9876');
						await shiftModal.getByRole('button', { name: 'Konfirmasi & Tutup Toko' }).click();
						await expect(page.getByRole('button', { name: /Kios Tutup/ })).toBeVisible();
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
