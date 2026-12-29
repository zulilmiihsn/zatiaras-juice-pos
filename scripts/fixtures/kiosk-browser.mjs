import { randomUUID } from 'node:crypto';
import { chromium, expect } from '@playwright/test';
import { verifyBrowserRollback } from './kiosk-browser-rollback.mjs';
import { startBrowserOrigin, backendOptions, loginFromBrowser } from './kiosk-browser-origin.mjs';

export { exerciseBranchOrigin } from './kiosk-branch-origin.mjs';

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
			await verifyBrowserRollback({ browser, origin, branch, username, password, errors });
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
				const nav = page.getByRole('navigation', { name: 'Navigasi utama' });
				await expect(nav.getByRole('link')).toHaveCount(2);
				await expect(nav.getByRole('link', { name: 'Kasir', exact: true })).toBeVisible();
				await expect(nav.getByRole('link', { name: 'Antrean', exact: true })).toBeVisible();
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
		// Pair the compiled offline UI coverage with a real replay into a quota-blocked branch.
		const replayPrepared = branch === 'berau' && quota === 'read';
		const preparedId = 'offline-racik-replay';
		const preparedName = 'Uji racik selesai offline';
		const cashier = await (await pages[0].request.get(origin + '/api/pos/kiosk')).json();
		const orderNumbers = await Promise.all(
			pages.map(async (page, i) => {
				if (replayPrepared && i === 0) {
					const { token } = await (await page.request.get(origin + '/api/csrf')).json();
					const send = async () => {
						const response = await page.request.post(origin + '/api/pos/kiosk', {
							headers: { origin, 'x-csrf-token': token },
							data: {
								expectedBranch: branch,
								expectedUserId: cashier.userId,
								prepared: true,
								sale: {
									id: preparedId,
									shiftId,
									payment: 'tunai',
									cash: 12000,
									customerName: preparedName,
									lines: [
										{
											productId: 'juice',
											qty: 1,
											unitPrice: 10000,
											portion: 'reguler',
											addOnIds: []
										}
									]
								}
							}
						});
						expect(response.ok(), await response.text()).toBe(true);
						return response.json();
					};
					const recorded = await send();
					expect(await send()).toEqual(recorded);
					expect(recorded).toMatchObject({
						receiptId: preparedId,
						orderNumber: expect.any(Number)
					});
					return String(recorded.orderNumber);
				}
				await page.reload();
				await page.getByRole('button', { name: /(?:Pilih|Tambah) Jus/ }).click();
				await page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();
				await page.getByRole('button', { name: /^Bayar Rp/ }).click();
				await page.getByLabel('Nama Pelanggan').fill('Pembeli uji');
				await page.getByRole('button', { name: 'Tunai', exact: true }).click();
				await page.getByRole('button', { name: 'Konfirmasi & Proses Transaksi' }).click();
				await page.getByPlaceholder('0', { exact: true }).fill('12000');
				const delivered = [];
				if (replayPrepared) {
					await page.route(origin + '/api/pos/kiosk', async (route) => {
						if (route.request().method() !== 'POST') return route.continue();
						const { sale } = route.request().postDataJSON();
						const response = await route.fetch();
						expect(response.ok(), await response.text()).toBe(true);
						delivered.push({ id: sale.id, receipt: await response.json() });
						// The actual coordinator accepted the payment; only the browser reply is lost.
						if (delivered.length === 1) return route.abort('failed');
						return route.fulfill({ response });
					});
				}
				await page.getByRole('button', { name: 'Selesai', exact: true }).click();
				if (replayPrepared) {
					await expect(
						page.getByText('Pembayaran belum terkonfirmasi', { exact: true })
					).toBeVisible();
					await expect(page.getByRole('dialog', { name: 'Transaksi Berhasil' })).toHaveCount(0);
					await page.getByRole('button', { name: 'Mengerti', exact: true }).click();
					await page.getByRole('button', { name: 'Ulangi pembayaran yang sama' }).click();
				}
				const receipt = page.getByRole('dialog', { name: 'Transaksi Berhasil' });
				await expect(receipt).toContainText('Rp 2.000');
				if (replayPrepared) {
					expect(delivered).toHaveLength(2);
					expect(delivered[1]).toEqual(delivered[0]);
					expect(delivered[0].receipt.receiptId).toBe(delivered[0].id);
					console.log(
						'kiosk-browser: lost committed reply recovered using the same sale and receipt'
					);
				}
				await receipt.getByRole('button', { name: 'Cetak Struk' }).click();
				await expect(page.locator('body')).toHaveAttribute('data-print-called', 'true');
				await expect(
					page.getByText('Perintah cetak terkirim. Periksa hasil pada printer.')
				).toBeVisible();
				return (await receipt.locator('[aria-label^="Nomor pesanan "]').textContent()).trim();
			})
		);
		expect(new Set(orderNumbers).size).toBe(2);
		// Two enrolled, kiosk-only sessions while D1 reads or writes are blocked.
		const feedUrl =
			origin +
			'/api/pos/kiosk?' +
			new URLSearchParams({ production: '1', branch, user: cashier.userId });
		expect((await pages[0].request.get(feedUrl + '-other')).status()).toBe(403);
		const readOrders = async (page) => {
			const response = await page.request.get(feedUrl);
			expect(response.status()).toBe(200);
			return (await response.json()).data.orders;
		};
		const first = await readOrders(pages[0]);
		expect(first).toHaveLength(2);
		expect(new Set(first.map((item) => item.key)).size).toBe(2);
		const openQueue = async (page) => {
			await page.goto(origin + '/pos');
			await expect(
				page
					.getByRole('main', { name: 'Kasir POS' })
					.getByRole('link', { name: 'Antrean', exact: true })
			).toHaveCount(0);
			await page
				.getByRole('navigation', { name: 'Navigasi utama' })
				.getByRole('link', { name: 'Antrean', exact: true })
				.click();
			await expect(page).toHaveURL(origin + '/antrean');
			if (outage) {
				const nav = page.getByRole('navigation', { name: 'Navigasi utama' });
				await expect(nav.getByRole('link')).toHaveCount(2);
				await expect(nav.getByRole('link', { name: 'Kasir', exact: true })).toBeVisible();
				await expect(nav.getByRole('link', { name: 'Antrean', exact: true })).toBeVisible();
			}
			await page.getByRole('tab', { name: 'Diproses' }).click();
			await expect(page.getByRole('tab', { name: 'Diproses' })).toHaveAttribute(
				'aria-selected',
				'true'
			);
		};
		const secondQueue = pages[1].locator('main');
		if (replayPrepared) {
			const pending = (await readOrders(pages[1])).filter((o) => o.key === 'kiosk:' + preparedId);
			expect(pending).toHaveLength(1);
			expect(pending[0].completed).toEqual(expect.any(String));
			expect(pending[0].items).toMatchObject([{ nama: 'Jus (Reguler)', jumlah: 1 }]);
			await openQueue(pages[1]);
			await pages[1].getByRole('tab', { name: 'Selesai' }).click();
			await expect(secondQueue.locator('article')).toHaveCount(1);
			await secondQueue
				.getByRole('button', { name: 'Lihat detail pesanan ' + preparedName })
				.click();
			await expect(pages[1].getByRole('dialog', { name: 'Detail pesanan' })).toContainText(
				'1× Jus (Reguler)'
			);
			await pages[1].getByRole('button', { name: 'Tutup detail pesanan' }).click();
			expect(
				await db
					.prepare('SELECT COUNT(*) AS n FROM buku_kas WHERE cabang_id=? AND idempotency_key=?')
					.bind(branch, 'kiosk:' + preparedId)
					.first('n')
			).toBe(0);
		}
		const unfinished = first.find((order) => !order.completed);
		expect(unfinished).toBeDefined();
		const finish = { idempotency_key: unfinished.key, target: 'done', expected_revision: 0 };
		expect((await pages[0].request.patch(feedUrl, { data: finish })).status()).toBe(403);
		const firstPage = pages[0];
		const feedStatuses = [];
		const captureFeed = (response) => {
			if (response.url() === feedUrl && response.request().method() === 'GET')
				feedStatuses.push(response.status());
		};
		const firstQueue = firstPage.locator('main');
		firstPage.on('response', captureFeed);
		try {
			await openQueue(firstPage);
			await expect(firstQueue.locator('article')).toHaveCount(replayPrepared ? 1 : 2);
		} catch (error) {
			const message = await firstQueue.locator('p.bg-amber-50').allTextContents();
			console.error('kiosk-browser: Antrean failed', { branch, quota, feedStatuses, message });
			throw error;
		} finally {
			firstPage.off('response', captureFeed);
		}
		await firstQueue
			.getByRole('button', { name: /Tandai selesai pesanan/ })
			.first()
			.click();
		await expect
			.poll(async () => (await readOrders(pages[1])).filter((o) => o.completed).length)
			.toBe(replayPrepared ? 2 : 1);
		await firstPage.getByRole('tab', { name: 'Selesai' }).click();
		await expect(firstQueue.locator('article')).toHaveCount(replayPrepared ? 2 : 1);
		if (replayPrepared) {
			// The kiosk-only panel must catch up on foregrounding without a second login or a timer.
			await pages[1].evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
			await expect(secondQueue.locator('article')).toHaveCount(2);
		}
		await changeShift(pages[1], 'close');
		if (outage) {
			await pages[1].goto(origin + '/pos');
			// Let the initial session read finish before simulating revocation on reconnect.
			await expect(pages[1].getByRole('main', { name: 'Kasir POS' })).toBeVisible();
			await expect(pages[1].getByRole('navigation', { name: 'Navigasi utama' })).toBeVisible();
			await pages[1].route('**/api/pos/kiosk', (route) => route.fulfill({ status: 401 }));
			const revoked = pages[1].waitForResponse(
				(response) => response.url() === origin + '/api/pos/kiosk' && response.status() === 401
			);
			await pages[1].evaluate(() => window.dispatchEvent(new Event('online')));
			await revoked;
			await expect(
				pages[1].getByRole('navigation', { name: 'Navigasi utama' }),
				'Server revoked kiosk session'
			).toHaveCount(0);
			await pages[1].unroute('**/api/pos/kiosk');
			const otherTab = await firstPage.context().newPage();
			await otherTab.goto(origin + '/login');
			await otherTab.evaluate(() => {
				// Logout rotates the revision, invalidating in-flight reads in both tabs.
				localStorage.setItem('zatiaras_session_revision', crypto.randomUUID());
				localStorage.removeItem('zatiaras_session');
				localStorage.removeItem('zatiaras_cashier_coordinator_revision');
			});
			await expect(
				firstPage.getByRole('navigation', { name: 'Navigasi utama' }),
				'Other tab revoked kiosk session'
			).toHaveCount(0);
			await otherTab.close();
		} else {
			const otherTab = await firstPage.context().newPage();
			await otherTab.goto(origin + '/login');
			await otherTab.evaluate(() => {
				const revision = crypto.randomUUID();
				localStorage.setItem('zatiaras_session_revision', revision);
				localStorage.removeItem('zatiaras_session');
				localStorage.setItem('zatiaras_cashier_coordinator_revision', revision);
			});
			await expect(
				firstPage
					.getByRole('navigation', { name: 'Navigasi utama' })
					.getByRole('link', { name: 'Beranda', exact: true })
			).toHaveCount(0);
			await otherTab.close();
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
