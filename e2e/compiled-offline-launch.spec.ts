import { expect, test, type Page, type Route } from '@playwright/test';
import { csrfPost, loginAsOwner, ownerUsernameForTest } from './helpers';
import { checkoutUatOrder, cleanupTransaction } from './antreanHelpers';

// Keep the real navigation sequence intact; only print browser diagnostics on failure.
async function observePosNavigation(page: Page, scenario = 'reconnect') {
	const session = await page.context().newCDPSession(page);
	const lifecycle: object[] = [];
	const assets = new Map<
		string,
		{ path: string; frame?: string; loader: string; at: number; initiator: string }
	>();
	const responses = new Map<string, object>();
	let staticCacheHits = 0;
	const pathOf = (url: string) => new URL(url).pathname;

	session.on('Page.frameNavigated', ({ frame }) => {
		if (!frame.parentId)
			lifecycle.push({
				event: 'commit',
				path: pathOf(frame.url),
				frame: frame.id,
				loader: frame.loaderId
			});
	});
	session.on('Page.frameDetached', ({ frameId, reason }) => {
		lifecycle.push({ event: 'detach', frame: frameId, reason });
	});
	session.on(
		'Network.requestWillBeSent',
		({ requestId, request, type, frameId, loaderId, timestamp, initiator }) => {
			const path = pathOf(request.url);
			const info = { path, frame: frameId, loader: loaderId, at: timestamp };
			if (type === 'Document') lifecycle.push({ event: 'document', requestId, ...info });
			else if (path.startsWith('/_app/immutable/'))
				assets.set(requestId, { ...info, initiator: initiator.type });
		}
	);
	session.on('Network.responseReceived', ({ requestId, response, type, timestamp }) => {
		const info = {
			status: response.status,
			serviceWorker: response.fromServiceWorker,
			workerSource: response.serviceWorkerResponseSource,
			routerSource: response.serviceWorkerRouterInfo?.actualSourceType,
			diskCache: response.fromDiskCache,
			at: timestamp
		};
		if (type === 'Document') lifecycle.push({ event: 'document-response', requestId, ...info });
		else if (assets.has(requestId)) {
			responses.set(requestId, info);
			if (info.routerSource === 'cache') staticCacheHits++;
			if (response.status >= 400)
				lifecycle.push({
					event: 'asset-http',
					requestId,
					...assets.get(requestId),
					response: info
				});
		}
	});
	session.on(
		'Network.loadingFailed',
		({ requestId, type, canceled, errorText, blockedReason, timestamp }) => {
			const asset = assets.get(requestId);
			if (type === 'Document' || asset) {
				lifecycle.push({
					event: type === 'Document' ? 'document-failure' : 'asset-failure',
					requestId,
					...asset,
					response: responses.get(requestId) ?? null,
					canceled,
					errorText,
					blockedReason,
					failedAt: timestamp
				});
			}
		}
	);
	await session.send('Page.enable');
	await session.send('Network.enable');

	return {
		get staticCacheHits() {
			return staticCacheHits;
		},
		logFailure: () => {
			const report = { scenario, requested: assets.size, responded: responses.size, lifecycle };
			console.error('POS_RECONNECT ' + JSON.stringify(report));
			// Publish bounded synthetic diagnostics without requiring access to the test artifact.
			if (process.env.GITHUB_ACTIONS === 'true') {
				const lines = lifecycle.slice(0, 35).map((event) => JSON.stringify(event));
				const summary = [`Module requests: ${assets.size}; responses: ${responses.size}`, ...lines]
					.join('\n')
					.replaceAll('%', '%25')
					.replaceAll('\n', '%0A');
				console.error(`::warning title=POS reconnect diagnostics::${summary}`);
			}
		},
		detach: () => session.detach().catch(() => undefined)
	};
}

test('compiled offline launch precaches cashier shells before visiting them', async ({
	page,
	context
}) => {
	await page.goto('/login');
	await expect
		.poll(
			() =>
				page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.active?.state),
			{ timeout: 30_000 }
		)
		.toBe('activated');
	const shells = await page.evaluate(async () => {
		const urls = (
			await Promise.all(
				(await caches.keys())
					.filter((k) => k.includes('precache'))
					.map(async (k) =>
						(await (await caches.open(k)).keys()).map((r) => new URL(r.url).pathname)
					)
			)
		).flat();
		return urls;
	});
	for (const path of ['/pos', '/pos/bayar', '/antrean', '/offline', '/offline/struk'])
		expect(shells).toContain(path);
	expect(shells.some((path) => path.startsWith('/api/'))).toBe(false);
	await page.close();
	await context.setOffline(true);
	const reopened = await context.newPage();
	const response = await reopened.goto('/', { waitUntil: 'commit' });
	expect(new URL(response!.url()).pathname).toBe('/offline');
	expect(response!.fromServiceWorker()).toBe(true);
	// Menyimpan tampilan tidak memberikan sesi atau ringkasan pada perangkat yang belum login.
	await expect(
		reopened.getByRole('heading', { name: 'Data belum tersedia offline' })
	).toBeVisible();
	await reopened.goto('/laporan', { waitUntil: 'commit' });
	await expect(
		reopened.getByRole('heading', { name: 'Data belum tersedia offline' })
	).toBeVisible();
	await reopened.getByRole('link', { name: 'Buka Kasir' }).click();
	await expect(reopened).toHaveURL(/\/login\?reason=offline_session_expired/);
});

test('compiled offline launch records cash and syncs after reopening from the app entry', async ({
	page,
	context
}) => {
	const password = process.env.UAT_PASSWORD;
	if (!password) throw new Error('Fixture akun uji tidak tersedia');
	await page.goto('/login');
	await expect(page.locator('form[data-hydrated="true"]')).toBeVisible({ timeout: 30_000 });
	await page.getByLabel('Pilih Cabang').selectOption('samarinda');
	await page.getByPlaceholder('Masukkan username').fill(ownerUsernameForTest(test.info().title));
	await page.getByPlaceholder('Masukkan password').fill(password);
	await page.getByRole('button', { name: 'Masuk', exact: true }).click();
	await expect(page).toHaveURL(/\/$/);
	await expect
		.poll(
			() =>
				page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.active?.state),
			{ timeout: 30_000 }
		)
		.toBe('activated');
	await page.goto('/pos');
	const menu = (tab: typeof page) =>
		tab.getByRole('button', { name: /(?:Pilih|Tambah) Es Teh UAT/ });
	await expect(menu(page)).toBeVisible({ timeout: 30_000 });
	const reopened = await context.newPage();
	await page.close();
	await context.setOffline(true);
	await reopened.goto('/laporan');
	await expect(
		reopened.getByRole('heading', { name: 'Data belum tersedia offline' })
	).toBeVisible();
	await reopened.goto('/');
	await expect(reopened).toHaveURL(/\/offline\?view=beranda$/);
	const launchProbe = await observePosNavigation(reopened, 'offline-summary-link');
	try {
		await reopened.getByRole('link', { name: 'Buka Kasir' }).click();
		await expect(reopened).toHaveURL(/\/pos$/);
		await menu(reopened).click();
	} catch (error) {
		launchProbe.logFailure();
		throw error;
	} finally {
		await launchProbe.detach();
	}
	await reopened.getByRole('button', { name: 'Jumbo Rp 10.000', exact: true }).click();
	await reopened.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();
	await reopened.getByRole('button', { name: /^Bayar Rp/ }).click();
	await expect(reopened).toHaveURL(/\/pos\/bayar$/);
	await reopened.getByLabel('Nama Pelanggan').fill('UAT buka POS offline');
	await reopened.getByRole('button', { name: 'Tunai', exact: true }).click();
	await reopened.getByRole('button', { name: 'Konfirmasi & Proses Transaksi' }).click();
	const cashInput = reopened.getByPlaceholder('0', { exact: true });
	await expect(reopened.getByText('Tanpa koneksi', { exact: true })).toBeVisible();
	await expect(cashInput).toBeVisible();
	await cashInput.fill('12000');
	await reopened.getByRole('button', { name: 'Selesai', exact: true }).click();
	await expect(
		reopened.getByText('Tersimpan di perangkat dan menunggu sinkronisasi.')
	).toBeVisible();
	const synced = reopened.waitForResponse(
		(response) => response.url().endsWith('/api/pos/transaction') && response.ok()
	);
	await context.setOffline(false);
	const response = await synced;
	const result = await response.json();
	expect(result.data).toMatchObject({ total_amount: 10000 });
	const replay = await reopened.evaluate(async (body) => {
		const { token } = await (await fetch('/api/csrf')).json();
		return (
			await fetch('/api/pos/transaction', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
				body
			})
		).json();
	}, response.request().postData());
	expect(replay.idempotent).toBe(true);
	expect(replay.data.transaction_id).toBe(result.data.transaction_id);
});

test('compiled offline launch keeps the same coordinated POS and replays offline cash safely', async ({
	page,
	context
}) => {
	const username = ownerUsernameForTest(test.info().title);
	const password = process.env.UAT_PASSWORD;
	if (!password) throw new Error('Fixture akun uji tidak tersedia');
	const attempts: string[] = [];
	const saved = new Set<string>();
	let disconnected = false;
	let kioskGetStatus = 200;
	let kioskPrice = 10_000;
	let kioskJumbo: number | null = null;
	let kioskCategory: { id: string; nama: string } | null = null;
	let kioskHasAddon = false;
	let branch = 'samarinda';
	let cashierId: string | undefined;
	await context.route('**/api/veriflogin', async (route) => {
		const response = await route.fetch();
		const login = await response.json();
		expect(response.ok()).toBe(true);
		cashierId = login.user.id;
		await route.fulfill({ response, json: { ...login, cashierPos: true } });
	});
	await context.route('**/api/pos/kiosk', async (route) => {
		// A fulfilled test route otherwise responds even when Chromium is offline.
		if (disconnected) return route.abort('internetdisconnected');
		const request = route.request();
		if (request.method() === 'GET') {
			if (kioskGetStatus !== 200) return route.fulfill({ status: kioskGetStatus });
			expect(cashierId).toBeTruthy();
			const expiresAt = Date.now() + 3600000;
			return route.fulfill({
				json: {
					scope: 'operasional',
					branch,
					userId: cashierId,
					username,
					pairedWebSession: true,
					expiresAt,
					catalogExpiresAt: expiresAt,
					pinRequired: false,
					shiftStatus: { state: 'open', id: 'offline-cash-shift', openingCash: 0 },
					products: [
						{
							id: 'juice',
							nama: 'Jus Offline Uji',
							harga: kioskPrice,
							hargaJumbo: kioskJumbo,
							tipe: 'minuman',
							gambar: null,
							deskripsi: null,
							category: kioskCategory,
							addOns: kioskHasAddon ? [{ id: 'honey', nama: 'Madu', harga: 1000 }] : []
						},
						{
							id: 'water',
							nama: 'Air Putih Uji',
							harga: 5000,
							hargaJumbo: null,
							tipe: 'minuman',
							gambar: null,
							deskripsi: null,
							category: null,
							addOns: [{ id: 'honey', nama: 'Madu', harga: 1000 }]
						}
					]
				}
			});
		}
		const { expectedBranch, expectedUserId, sale, prepared } = request.postDataJSON();
		expect(expectedBranch).toBe('samarinda');
		expect(expectedUserId).toBe(cashierId);
		expect(sale.shiftId).toBe('offline-cash-shift');
		expect(prepared === true).toBe(sale.customerName === 'Uji Pembayaran Tunai');
		expect(sale).not.toHaveProperty('prepared');
		attempts.push(sale.id);
		if (sale.customerName === 'Uji Perlu Diperiksa')
			return route.fulfill({ status: 409, json: { message: 'Shift aktif sudah berubah.' } });
		if (!saved.has(sale.id)) {
			saved.add(sale.id);
			return route.abort('failed');
		}
		return route.fulfill({
			json: {
				receiptId: sale.id,
				orderNumber: 5,
				receipt: {
					items: [
						{
							product_id: 'juice',
							nama: 'Jus Offline Uji',
							porsi: 'reguler',
							jumlah: 1,
							harga: 10000,
							nominal: 10000,
							harga_dasar: 10000,
							total_tambahan: 0,
							tambahan: []
						}
					],
					total_amount: 10000,
					total_qty: 1,
					customer_name: sale.customerName,
					cash_received: 12000,
					change: 2000,
					metode_bayar: 'tunai',
					committed_at: '2026-12-01T01:00:00.000Z'
				}
			}
		});
	});
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto('/login');
	await expect(page.locator('form[data-hydrated="true"]')).toBeVisible({ timeout: 30_000 });
	await page.getByLabel('Pilih Cabang').selectOption('samarinda');
	await page.getByPlaceholder('Masukkan username').fill(username);
	await page.getByPlaceholder('Masukkan password').fill(password);
	await page.getByRole('button', { name: 'Masuk', exact: true }).click();
	await expect(page).toHaveURL(/\/$/);
	await expect
		.poll(() => page.evaluate(() => Boolean(localStorage.getItem('zatiaras_pos_snapshot_v1'))))
		.toBe(true);
	await expect
		.poll(
			() =>
				page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.active?.state),
			{ timeout: 30_000 }
		)
		.toBe('activated');
	await page.goto('/pos');
	const cashier = page.getByRole('main', { name: 'Kasir POS' });
	await expect(cashier).toBeVisible();
	await expect(cashier.getByRole('button', { name: 'Aneka Jus', exact: true })).toHaveCount(0);
	kioskCategory = { id: 'juice-category', nama: 'Aneka Jus' };
	await page.evaluate(() => window.dispatchEvent(new Event('online')));
	await expect(cashier.getByRole('button', { name: 'Aneka Jus', exact: true })).toBeVisible();
	await cashier.getByRole('button', { name: 'Aneka Jus', exact: true }).click();
	await expect(
		cashier.getByRole('button', { name: /(?:Pilih|Tambah) Jus Offline Uji/ })
	).toBeVisible();
	await expect(cashier.getByRole('link', { name: 'Antrean', exact: true })).toHaveCount(0);
	kioskCategory = null;
	await page.evaluate(() => window.dispatchEvent(new Event('online')));
	await expect(cashier.getByRole('button', { name: 'Aneka Jus', exact: true })).toHaveCount(0);
	await expect(
		cashier.getByRole('button', { name: /(?:Pilih|Tambah) Jus Offline Uji/ })
	).toBeVisible();
	kioskHasAddon = true;
	await page.evaluate(() => window.dispatchEvent(new Event('online')));
	await cashier.getByRole('button', { name: /(?:Pilih|Tambah) Jus Offline Uji/ }).click();
	await expect(page.getByRole('button', { name: /Jumbo/ })).toBeDisabled();
	kioskJumbo = 18_000;
	await page.evaluate(() => window.dispatchEvent(new Event('online')));
	await expect(page.getByRole('button', { name: /Jumbo/ })).toBeEnabled();
	await page.getByRole('button', { name: /Jumbo/ }).click();
	await expect(page.getByRole('button', { name: 'Tambah Rp 18.000', exact: true })).toBeVisible();
	kioskJumbo = null;
	await page.evaluate(() => window.dispatchEvent(new Event('online')));
	await expect(page.getByRole('button', { name: /Jumbo/ })).toBeDisabled();
	await page.getByRole('button', { name: /Madu/ }).click();
	await expect(page.getByRole('button', { name: 'Tambah Rp 11.000', exact: true })).toBeVisible();
	kioskHasAddon = false;
	await page.evaluate(() => window.dispatchEvent(new Event('online')));
	await expect(page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true })).toBeVisible();
	await page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();
	await cashier.getByRole('button', { name: /(?:Pilih|Tambah) Jus Offline Uji/ }).click();
	kioskPrice = 15_000;
	await page.evaluate(() => window.dispatchEvent(new Event('online')));
	await expect(page.getByRole('button', { name: 'Tambah Rp 15.000', exact: true })).toBeVisible();
	await page.getByRole('button', { name: 'Tambah Rp 15.000', exact: true }).click();
	await expect(
		page.getByText('Harga item di keranjang berubah. Hapus item lama sebelum menambah lagi.')
	).toBeVisible();
	await page.keyboard.press('Escape');
	await page.getByRole('button', { name: /Buka keranjang pesanan, 1 item/ }).click();
	await page.getByRole('button', { name: 'Tambah jumlah item' }).click();
	await expect(
		page.getByText('Harga item di keranjang berubah. Hapus item lama sebelum menambah lagi.')
	).toBeVisible();
	await expect(
		page.getByRole('dialog', { name: 'Keranjang Pesanan' }).getByText('1 Item', { exact: true })
	).toBeVisible();
	await page.keyboard.press('Escape');
	await cashier.getByRole('button', { name: /(?:Pilih|Tambah) Jus Offline Uji/ }).click();
	kioskPrice = 10_000;
	await page.evaluate(() => window.dispatchEvent(new Event('online')));
	await expect(page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true })).toBeVisible();
	await page.keyboard.press('Escape');
	await page.getByRole('button', { name: /Buka keranjang pesanan, 1 item/ }).click();
	await page.getByRole('button', { name: 'Kosongkan seluruh keranjang' }).click();
	const addDraft = async (tab: typeof page) => {
		await tab.getByRole('button', { name: /(?:Pilih|Tambah) Jus Offline Uji/ }).click();
		await tab.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();
	};
	const hasCopy = (view: 'beranda' | 'laporan') =>
		page.evaluate(
			(view) => Boolean(localStorage.getItem(`zatiaras_offline_summary_v1:${view}`)),
			view
		);
	await expect.poll(() => hasCopy('beranda')).toBe(true);
	await page.goto('/laporan');
	await expect.poll(() => hasCopy('laporan')).toBe(true);
	const { promise: waiting, resolve: disconnectSessionCheck } = Promise.withResolvers<void>();
	const check = async (route: Route) => {
		await waiting;
		if (disconnected) return route.abort('internetdisconnected');
		return route.continue();
	};
	await page.route('**/api/session', check);
	const sessionRead = page.waitForRequest((req) => new URL(req.url()).pathname === '/api/session');
	await page.goto('/');
	await sessionRead;
	// Verify this tab is controlled and the actual POS precache contract is complete.
	await expect
		.poll(
			() =>
				page.evaluate(async () => {
					const worker = navigator.serviceWorker.controller;
					if (!worker) return false;
					return new Promise<boolean>((resolve) => {
						const channel = new MessageChannel();
						const finish = (ready: boolean) => {
							clearTimeout(timer);
							channel.port1.close();
							resolve(ready);
						};
						const timer = setTimeout(() => finish(false), 2_000);
						channel.port1.onmessage = (event) => finish(event.data === true);
						worker.postMessage({ type: 'POS_OFFLINE_SHELL' }, [channel.port2]);
					});
				}),
			{ timeout: 15_000 }
		)
		.toBe(true);
	// Drop connectivity during auth validation and keep this Beranda tab open for replay.
	disconnected = true;
	await context.setOffline(true);
	disconnectSessionCheck();
	await expect(page.getByRole('main', { name: 'Beranda offline' })).toBeVisible();
	await expect(page).toHaveURL(/\/$/);
	const reopened = await context.newPage();
	await reopened.setViewportSize({ width: 390, height: 844 });
	// Playwright's default failure snapshot can show the original Beranda tab, not this one.
	const failedModules = new Set<string>();
	reopened.on('requestfailed', (request) => {
		const path = new URL(request.url()).pathname;
		if (path.startsWith('/_app/immutable/')) failedModules.add(path);
	});
	const launchProbe = await observePosNavigation(reopened, 'offline-cold-navigation');
	try {
		const offlinePos = await reopened.goto('/pos');
		expect(offlinePos?.fromServiceWorker()).toBe(true);
		await expect(reopened.getByRole('main', { name: 'Kasir POS' })).toBeVisible();
		expect(
			launchProbe.staticCacheHits,
			'Chromium serves offline Kasir assets via its cache route'
		).toBeGreaterThan(0);
	} catch (cause) {
		launchProbe.logFailure();
		const evidence = await reopened.evaluate(
			async (paths) => {
				const cached = new Set<string>();
				for (const name of (await caches.keys()).filter((key) => key.includes('precache'))) {
					for (const request of await (await caches.open(name)).keys()) {
						cached.add(new URL(request.url).pathname);
					}
				}
				return {
					path: location.pathname,
					controlled: Boolean(navigator.serviceWorker.controller),
					modules: paths.map((path) => ({ path, inPrecache: cached.has(path) }))
				};
			},
			[...failedModules]
		);
		await test.info().attach('reopened-offline-pos', {
			body: JSON.stringify(evidence),
			contentType: 'application/json'
		});
		throw cause;
	} finally {
		await launchProbe.detach();
	}
	await expect(
		reopened.getByText('Tunai & QRIS disimpan di HP, lalu dikirim saat server bisa dihubungi.')
	).toBeVisible();
	const posStatusStyle = await reopened
		.getByRole('complementary', { name: 'Status kasir' })
		.evaluate((el) => getComputedStyle(el).position);
	expect(posStatusStyle).toBe('fixed');
	await test.info().attach('kasir-offline-390px', {
		body: await reopened.screenshot(),
		contentType: 'image/png'
	});
	await addDraft(reopened);
	const cash = async (tab: typeof page, name: string, failStorage = false) => {
		await tab.getByRole('button', { name: /Buka keranjang pesanan/ }).click();
		await tab.getByRole('button', { name: /Lanjut ke Pembayaran/ }).click();
		await expect(tab.getByRole('button', { name: 'QRIS', exact: true })).toBeEnabled();
		const title = tab.getByText('Mode lokal', { exact: true });
		await expect(title).toBeVisible();
		const bayarStatusStyle = await tab
			.getByRole('complementary', { name: 'Status koneksi pembayaran' })
			.evaluate((el) => getComputedStyle(el).position);
		expect(bayarStatusStyle).toBe('fixed');
		const header = await tab
			.getByRole('heading', { name: 'Konfirmasi Pembayaran' })
			.locator('xpath=ancestor::div[contains(@class,"page-header")]')
			.boundingBox();
		const status = await title.boundingBox();
		expect(header && status && status.y >= header.y + header.height).toBe(true);
		if (failStorage)
			await test.info().attach('bayar-offline-390px', {
				body: await tab.screenshot(),
				contentType: 'image/png'
			});
		await tab.getByLabel('Nama Pelanggan').fill(name);
		await tab.getByRole('button', { name: 'Tunai', exact: true }).click();
		await tab.getByRole('button', { name: 'Konfirmasi & Proses Transaksi' }).click();
		await tab.getByPlaceholder('0', { exact: true }).fill('12000');
		const finish = tab.getByRole('button', { name: 'Selesai', exact: true });
		const receipt = tab.getByRole('dialog', { name: 'Transaksi Tersimpan' });
		if (failStorage) {
			await tab.evaluate(() => {
				const put = IDBObjectStore.prototype.put;
				IDBObjectStore.prototype.put = function (value, key) {
					if (typeof key === 'string' && key.startsWith('kiosk-sales-v1:')) {
						IDBObjectStore.prototype.put = put;
						throw new DOMException('Fixture storage full', 'QuotaExceededError');
					}
					return put.call(this, value, key);
				};
			});
			await finish.click();
			await expect(tab.getByText(/Pembayaran belum tersimpan di HP/)).toBeVisible();
			await expect(receipt).toHaveCount(0);
			await tab.getByRole('button', { name: 'Mengerti', exact: true }).click();
			await tab.getByRole('button', { name: 'Simpan pembayaran yang sama' }).click();
		} else await finish.click();
		await expect(receipt).toContainText('Tersimpan di HP, belum masuk laporan.');
		await expect(receipt.getByRole('button', { name: 'Cetak Struk' })).toHaveCount(0);
	};
	await cash(reopened, 'Uji Pembayaran Tunai', true);
	await reopened.close();
	const summaryTab = await context.newPage();
	for (const [path, view] of [
		['/', 'Beranda'],
		['/laporan', 'Laporan']
	] as const) {
		const result = await summaryTab.goto(path);
		expect(result?.fromServiceWorker()).toBe(true);
		const summary = summaryTab.getByRole('main', { name: `${view} offline` });
		await expect(summary.getByRole('heading', { name: 'Data terakhir saat online' })).toBeVisible();
		await expect(summary.getByText('Transaksi tersimpan di HP ini')).toBeVisible();
		await expect(summary.getByText('Perkiraan sementara · bukan laporan resmi')).toBeVisible();
	}
	await summaryTab.close();
	const finalTab = await context.newPage();
	await finalTab.setViewportSize({ width: 390, height: 844 });
	await finalTab.goto('/pos');
	await expect(finalTab.getByText(/1 transaksi tersimpan di HP/)).toBeVisible();
	await finalTab.getByRole('link', { name: 'Antrean', exact: true }).click();
	await expect(finalTab).toHaveURL(/\/antrean/);
	await finalTab.getByRole('tab', { name: 'Diproses' }).click();
	await expect(finalTab.getByRole('tab', { name: 'Diproses' })).toHaveAttribute(
		'aria-selected',
		'true'
	);
	const production = finalTab.locator('main');
	await expect(production).toContainText('Uji Pembayaran Tunai');
	await expect(production).toContainText('Jus Offline Uji');
	await expect(production.locator('article')).toHaveCount(1);
	await production
		.getByRole('button', { name: 'Tandai selesai pesanan Uji Pembayaran Tunai' })
		.click();
	await finalTab.getByRole('tab', { name: 'Selesai' }).click();
	await expect(production.locator('article')).toHaveCount(1);
	await expect(production).toContainText('Uji Pembayaran Tunai');
	await expect(production).toContainText('Di HP ini · belum terkirim');
	await finalTab.reload();
	await finalTab.getByRole('tab', { name: 'Selesai' }).click();
	await expect(production.locator('article')).toHaveCount(1);
	await expect(production).toContainText('Uji Pembayaran Tunai');
	await finalTab.goto('/pos');
	await addDraft(finalTab);
	await cash(finalTab, 'Uji Perlu Diperiksa');
	await finalTab
		.getByRole('dialog', { name: 'Transaksi Tersimpan' })
		.getByRole('button', { name: 'Kembali ke Kasir' })
		.click();
	expect(attempts).toHaveLength(0);
	await finalTab.close();
	disconnected = false;
	branch = 'berau';
	await context.setOffline(false);
	// A different authenticated branch must not pick up the old POS snapshot or queue.
	await expect
		.poll(() => page.evaluate(() => localStorage.getItem('zatiaras_pos_snapshot_v1')))
		.toBeNull();
	expect(attempts).toHaveLength(0);
	await context.setOffline(true);
	branch = 'samarinda';
	await context.setOffline(false);
	await expect.poll(() => attempts.length, { timeout: 45_000 }).toBe(3);
	await expect(page).toHaveURL(/\/$/);
	const reconnectProbe = await observePosNavigation(page);
	try {
		disconnected = true;
		await context.setOffline(true);
		const report = await context.newPage();
		await report.goto('/laporan');
		await expect(report.getByText('1 transaksi perlu diperiksa di Kasir.')).toBeVisible();
		await expect(report.getByText('Transaksi tersimpan di HP ini')).toHaveCount(0);
		await expect(report.getByText('Perkiraan sementara · bukan laporan resmi')).toHaveCount(0);
		await report.close();
		disconnected = false;
		await context.setOffline(false);
		await page.goto('/pos');
		await expect(page.getByText('1 transaksi perlu diperiksa')).toBeVisible();
	} catch (error) {
		reconnectProbe.logFailure();
		throw error;
	} finally {
		await reconnectProbe.detach();
	}
	await page.getByText('Lihat alasan').click();
	await expect(page.getByText('Uji Perlu Diperiksa · Tunai · Rp 10.000')).toBeVisible();
	await expect(page.getByText(/Shift aktif sudah berubah/)).toBeVisible();
	expect(attempts).toHaveLength(3);
	expect(attempts[0]).toBe(attempts[1]);
	expect(attempts[2]).not.toBe(attempts[0]);
	expect(saved.size).toBe(1);
	// An HTTP outage is not the same as turning off the device's network.
	kioskGetStatus = 503;
	await page.evaluate(() => window.dispatchEvent(new Event('online')));
	await expect(page.getByText('Mode lokal', { exact: true })).toBeVisible();
	for (const status of [429, 500, 503]) {
		kioskGetStatus = status;
		await page.goto('/pos');
		expect(await page.evaluate(() => navigator.onLine)).toBe(true);
		await expect(page.getByRole('main', { name: 'Kasir POS' })).toBeVisible();
		await expect(page.getByText('Mode lokal', { exact: true })).toBeVisible();
	}
	await addDraft(page);
	// The same shift refreshes its menu while the QRIS confirmation is open.
	await page.getByRole('button', { name: /Buka keranjang pesanan/ }).click();
	await page.getByRole('button', { name: /Lanjut ke Pembayaran/ }).click();
	await page.getByLabel('Nama Pelanggan').fill('Uji Perubahan Harga');
	await page.getByRole('button', { name: 'QRIS', exact: true }).click();
	await page.getByRole('button', { name: 'Konfirmasi & Proses Transaksi' }).click();
	const confirmQris = page.getByRole('button', { name: 'Sudah Diperiksa' });
	await expect(confirmQris).toBeVisible();
	kioskPrice = 15_000;
	kioskGetStatus = 200;
	await page.evaluate(() => window.dispatchEvent(new Event('online')));
	const changedPrice = page.getByText(/Harga .* berubah dari Rp10\.000 menjadi Rp15\.000/);
	await expect(changedPrice).toBeVisible();
	await expect(confirmQris).toHaveCount(0);
	// An HTTP outage must not let a restored draft bypass the same check.
	kioskGetStatus = 503;
	await page.goto('/pos/bayar');
	await expect(changedPrice).toBeVisible();
	for (const name of ['Tunai', 'QRIS'])
		await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
	expect(attempts).toHaveLength(3);
	await page.getByRole('link', { name: 'Kembali ke Kasir' }).click();
	await expect(page.getByRole('main', { name: 'Kasir POS' })).toBeVisible();
	// Restore the original menu for the existing draft without replacing or duplicating its item.
	kioskPrice = 10_000;
	kioskGetStatus = 200;
	await page.goto('/pos');
	await expect(page.getByRole('main', { name: 'Kasir POS' })).toBeVisible();
	kioskGetStatus = 503;
	await page.goto('/pos');
	await expect(page.getByText('Mode lokal', { exact: true })).toBeVisible();
	await cash(page, 'Uji Pembayaran Tunai');
	expect(attempts).toHaveLength(3);
	// A transient response must not grant access to a device without a usable snapshot.
	const snapshotKey = 'zatiaras_pos_snapshot_v1';
	const snapshot = await page.evaluate((key) => {
		const raw = localStorage.getItem(key);
		localStorage.removeItem(key);
		return raw;
	}, snapshotKey);
	if (!snapshot) throw new Error('Sesi kasir uji harus sudah tersimpan.');
	await page.goto('/pos');
	await expect(page.getByText('Kasir belum tersedia', { exact: true })).toBeVisible();
	await expect(page.getByRole('main', { name: 'Kasir POS' })).toHaveCount(0);
	await page.evaluate(
		({ key, raw }) => {
			const expired = JSON.parse(raw);
			expired.session.expiresAt = 1;
			localStorage.setItem(key, JSON.stringify(expired));
		},
		{ key: snapshotKey, raw: snapshot }
	);
	await page.goto('/pos');
	await expect(page.getByText('Kasir belum tersedia', { exact: true })).toBeVisible();
	await page.evaluate(({ key, raw }) => localStorage.setItem(key, raw), {
		key: snapshotKey,
		raw: snapshot
	});
	await page.goto('/pos');
	await expect(page.getByRole('main', { name: 'Kasir POS' })).toBeVisible();
	// Explicit access denial received by an open POS invalidates that local fallback.
	kioskGetStatus = 403;
	await page.evaluate(() => window.dispatchEvent(new Event('online')));
	await expect(page.getByText('Kasir belum tersedia', { exact: true })).toBeVisible();
	await expect(page.getByRole('main', { name: 'Kasir POS' })).toHaveCount(0);
	await expect
		.poll(() => page.evaluate((key) => localStorage.getItem(key), snapshotKey))
		.toBeNull();
	kioskGetStatus = 503;
	await page.goto('/pos');
	await expect(page.getByText('Kasir belum tersedia', { exact: true })).toBeVisible();
});

test('compiled caller updates the Antrean badge over WebSocket after checkout on another device', async ({
	page,
	browser
}) => {
	const cashier = await browser.newPage();
	try {
		await loginAsOwner(cashier, test.info().title + 'A');
		let receivedSale = false;
		page.on('websocket', (socket) => {
			if (new URL(socket.url()).pathname !== '/api/realtime') return;
			socket.on('framereceived', ({ payload }) => {
				if (typeof payload !== 'string' || !payload.startsWith('{')) return;
				if (['buku_kas', 'transaksi_kasir'].includes(JSON.parse(payload).table))
					receivedSale = true;
			});
		});
		const initial = page.waitForResponse((response) => {
			const url = new URL(response.url());
			return url.pathname === '/api/antrean' && url.searchParams.get('count_only') === '1';
		});
		await loginAsOwner(page);
		const before = (await (await initial).json()).data.pending_count;
		expect(Number.isSafeInteger(before)).toBe(true);
		const badge = page.getByRole('navigation', { name: 'Navigasi utama' }).getByRole('status', {
			name: /pesanan belum selesai/
		});
		if (before > 0) await expect(badge).toHaveText(String(before));
		let navigated = false;
		page.on('framenavigated', (frame) => {
			if (frame === page.mainFrame()) navigated = true;
		});
		const order = await checkoutUatOrder(cashier, 'UAT realtime Antrean');
		try {
			await expect.poll(() => receivedSale).toBe(true);
			await expect(badge).toHaveAccessibleName(`${before + 1} pesanan belum selesai`);
			expect(navigated).toBe(false);
		} finally {
			await cleanupTransaction(cashier, order.transactionId);
		}
	} finally {
		await cashier.close();
	}
});

test('compiled offline launch keeps Catat and committed receipts without crossing accounts', async ({
	page,
	context
}) => {
	await loginAsOwner(page);
	const order = await checkoutUatOrder(page, 'Struk offline uji');
	const receiptCard = page.getByRole('button', {
		name: new RegExp(`^Nomor pesanan ${order.orderLabel}(?: |$)`)
	});
	await page.goto('/pengaturan/riwayat');
	await expect(receiptCard).toBeVisible();
	await expect
		.poll(() =>
			page.evaluate(() => Boolean(localStorage.getItem('zatiaras_offline_records_v1:struk')))
		)
		.toBe(true);
	const historyRoute = '**/api/pos/history?*';
	for (const status of [429, 503]) {
		await context.route(historyRoute, (route) =>
			route.fulfill({ status, json: { message: 'Uji gangguan' } })
		);
		await page.goto('/pengaturan/riwayat');
		expect(await page.evaluate(() => navigator.onLine)).toBe(true);
		await expect(page.getByText('Struk tersimpan di HP ini.', { exact: false })).toBeVisible();
		await expect(receiptCard).toBeVisible();
		await context.unroute(historyRoute);
	}
	await context.route(historyRoute, (route) =>
		route.fulfill({ status: 403, json: { message: 'Uji akses ditolak' } })
	);
	await page.goto('/pengaturan/riwayat');
	await expect(page.getByText('Gagal memuat data transaksi')).toBeVisible();
	await expect(receiptCard).toHaveCount(0);
	await expect
		.poll(() => page.evaluate(() => localStorage.getItem('zatiaras_offline_records_v1:struk')))
		.toBeNull();
	await context.unroute(historyRoute);
	await page.goto('/pengaturan/riwayat');
	await expect(receiptCard).toBeVisible();
	await page.goto('/catat');
	await expect(page.locator('#catat-form')).toBeVisible();
	await expect
		.poll(() =>
			page.evaluate(() => Boolean(localStorage.getItem('zatiaras_offline_records_v1:catat')))
		)
		.toBe(true);
	await expect
		.poll(() =>
			page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.active?.state)
		)
		.toBe('activated');
	await expect
		.poll(() =>
			page.evaluate(() => {
				const records = JSON.parse(
					localStorage.getItem('zatiaras_offline_records_v1:catat') ?? 'null'
				);
				const shift = JSON.parse(localStorage.getItem('zatiaras_catat_shift_v1') ?? 'null');
				return Boolean(
					shift?.id &&
					shift.scope?.branch === 'samarinda' &&
					shift.scope.userId === records?.scope?.userId &&
					shift.scope.revision === records?.scope?.revision &&
					shift.scope.role === records?.scope?.role
				);
			})
		)
		.toBe(true);
	const name = 'Pengeluaran offline uji';
	await context.setOffline(true);
	await page.reload();
	await expect(
		page.getByText('Mode lokal. Catatan menunggu sinkronisasi dan belum masuk laporan.')
	).toBeVisible();
	await page.getByRole('button', { name: '- Pengeluaran' }).click();
	await page.locator('#nominal-input').fill('7500');
	await page.locator('#nama-input').fill(name);
	await page
		.getByRole('button', { name: /Simpan Transaksi/ })
		.filter({ visible: true })
		.click();
	await expect(page.getByText('Tersimpan di HP. Belum masuk laporan.')).toBeVisible();
	await page.reload();
	await expect(page.getByText(name, { exact: true })).toBeVisible();
	await expect(page.getByText('Belum tersinkron', { exact: true })).toBeVisible();
	await page.goto('/pengaturan/riwayat');
	await expect(page).toHaveURL(/\/offline\/struk$/);
	await expect(page.getByText('Struk tersimpan di HP ini.', { exact: false })).toBeVisible();
	await expect(receiptCard).toBeVisible();
	await receiptCard.click();
	await expect(page.getByRole('dialog', { name: 'Detail Transaksi' })).toBeVisible();
	await expect(page.getByRole('dialog', { name: 'Detail Transaksi' })).toContainText(
		order.customer
	);
	await page.reload();
	await expect(page).toHaveURL(/\/offline\/struk$/);
	await expect(receiptCard).toBeVisible();
	await page.evaluate(() => localStorage.setItem('selectedBranch', 'berau'));
	await page.reload();
	await expect(page).toHaveURL(/\/offline\/struk$/);
	await expect(
		page.getByText('Belum ada salinan struk untuk sesi ini.', { exact: false })
	).toBeVisible();
	await expect(receiptCard).toHaveCount(0);
	await page.goto('/catat');
	await expect(page.locator('#catat-form')).not.toBeVisible();

	await page.evaluate(() => localStorage.setItem('selectedBranch', 'samarinda'));
	const synced = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === '/api/buku-kas' &&
			response.request().method() === 'POST' &&
			response.ok()
	);
	await context.setOffline(false);
	const response = await synced;
	const { payload } = response.request().postDataJSON();
	expect(payload).toMatchObject({ nominal: 7500, deskripsi: name, tipe: 'out' });
	expect(typeof payload.queued_catat_user_id).toBe('string');
	const replay = await csrfPost(page, '/api/buku-kas', { branch: 'samarinda', payload });
	expect(replay.ok()).toBe(true);
	expect((await replay.json()).duplicate).toBe(true);
	await expect
		.poll(async () => {
			const result = await page.request.get(
				`/api/buku-kas?sumber=catat&id=${encodeURIComponent(payload.id)}`
			);
			return result.ok() ? (await result.json()).length : -1;
		})
		.toBe(1);
	const { token } = await (await page.request.get('/api/csrf')).json();
	const wrongUser = await page.request.post('/api/buku-kas', {
		headers: { 'X-CSRF-Token': token },
		data: { branch: 'samarinda', payload: { ...payload, queued_catat_user_id: 'different-user' } }
	});
	expect(wrongUser.status()).toBe(403);
	await expect((await wrongUser.json()).message).toContain('akun, cabang dan izin Catat yang sama');
	const wrongShift = await csrfPost(page, '/api/buku-kas', {
		branch: 'samarinda',
		payload: { ...payload, id: 'owned-wrong-catat-shift', id_sesi_toko: 'closed-absent' }
	});
	expect(wrongShift.status()).toBe(409);
	await cleanupTransaction(page, order.transactionId);
});

test('compiled offline launch offers a native receipt retry when entry modules abort', async ({
	page
}) => {
	const entry = '**/_app/immutable/entry/*.js';
	const blocked = page.waitForEvent('requestfailed', (request) =>
		new URL(request.url()).pathname.startsWith('/_app/immutable/entry/')
	);
	await page.route(entry, (route) => route.abort('aborted'));
	await page.goto('/offline/struk');
	await blocked;
	const retry = page.getByRole('link', { name: 'Muat ulang riwayat struk' });
	await expect(retry).toBeVisible();
	await expect(retry).toHaveAttribute('href', '/offline/struk');
	await page.unroute(entry);
	await retry.click();
	await expect(
		page.getByText('Belum ada salinan struk untuk sesi ini.', { exact: false })
	).toBeVisible();
	await expect(retry).toHaveCount(0);
});

test('compiled offline launch reopens saved receipts without a manual retry', async ({
	page,
	context
}) => {
	await loginAsOwner(page);
	const order = await checkoutUatOrder(page, 'Struk buka ulang');
	const cardName = new RegExp(`^Nomor pesanan ${order.orderLabel}(?: |$)`);
	await page.goto('/pengaturan/riwayat');
	await expect(page.getByRole('button', { name: cardName })).toBeVisible();
	await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
	await context.setOffline(true);
	const viewer = await context.newPage();
	try {
		const card = viewer.getByRole('button', { name: cardName });
		// Every navigation must hydrate unaided, including a cold tab and repeated reloads.
		for (let pass = 0; pass < 4; pass++) {
			const response =
				pass === 0 ? await viewer.goto('/pengaturan/riwayat') : await viewer.reload();
			expect(response?.fromServiceWorker()).toBe(true);
			await expect(viewer).toHaveURL(/\/offline\/struk$/);
			await expect(card).toBeVisible();
			await expect(viewer.getByRole('link', { name: 'Muat ulang riwayat struk' })).toHaveCount(0);
		}
		await card.click();
		const details = viewer.getByRole('dialog', { name: 'Detail Transaksi' });
		await expect(details).toContainText(order.customer);
		await page.evaluate(() => localStorage.setItem('selectedBranch', 'berau'));
		await expect(details).toHaveCount(0);
		await expect(card).toHaveCount(0);
		await expect(
			viewer.getByText('Belum ada salinan struk untuk sesi ini.', { exact: false })
		).toBeVisible();
	} finally {
		await viewer.close();
		await page.evaluate(() => localStorage.setItem('selectedBranch', 'samarinda'));
		await context.setOffline(false);
		await cleanupTransaction(page, order.transactionId);
	}
});
