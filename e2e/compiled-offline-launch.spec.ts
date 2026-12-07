import { expect, test, type Route } from '@playwright/test';
import { ownerUsernameForTest } from './helpers';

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
	for (const path of ['/pos', '/pos/bayar', '/antrean', '/offline']) expect(shells).toContain(path);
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
	await reopened.getByRole('link', { name: 'Buka Kasir' }).click();
	await expect(reopened).toHaveURL(/\/pos$/);
	await menu(reopened).click();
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
							harga: 10000,
							hargaJumbo: null,
							tipe: 'minuman',
							gambar: null,
							deskripsi: null,
							category: null,
							addOns: []
						}
					]
				}
			});
		}
		const { expectedBranch, expectedUserId, sale } = request.postDataJSON();
		expect(expectedBranch).toBe('samarinda');
		expect(expectedUserId).toBe(cashierId);
		expect(sale.shiftId).toBe('offline-cash-shift');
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
	const offlinePos = await reopened.goto('/pos');
	expect(offlinePos?.fromServiceWorker()).toBe(true);
	try {
		await expect(reopened.getByRole('main', { name: 'Kasir POS' })).toBeVisible();
	} catch (cause) {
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
	}
	await expect(
		reopened.getByText('Tunai & QRIS disimpan di HP, lalu dikirim saat online.')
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
		const title = tab.getByText('Tanpa koneksi', { exact: true });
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
	await page.getByText('Lihat alasan').click();
	await expect(page.getByText('Uji Perlu Diperiksa · Tunai · Rp 10.000')).toBeVisible();
	await expect(page.getByText(/Shift aktif sudah berubah/)).toBeVisible();
	expect(attempts).toHaveLength(3);
	expect(attempts[0]).toBe(attempts[1]);
	expect(attempts[2]).not.toBe(attempts[0]);
	expect(saved.size).toBe(1);
});
