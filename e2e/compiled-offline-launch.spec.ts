import { expect, test } from '@playwright/test';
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
	expect(new URL(response!.url()).pathname).toBe('/pos');
	expect(response!.fromServiceWorker()).toBe(true);
	// Menyimpan tampilan tidak memberikan sesi pada perangkat yang belum login.
	await expect(reopened).toHaveURL(/\/login\?reason=offline_session_expired/);
	await reopened.goto('/laporan', { waitUntil: 'commit' });
	await expect(reopened.getByRole('heading', { name: 'Koneksi terputus' })).toBeVisible();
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
	await reopened.goto('/');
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
	await expect(reopened.getByText('Mode Offline Aktif')).toBeVisible();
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
	const attempts: string[] = [];
	const saved = new Set<string>();
	let disconnected = false;
	await context.addInitScript(() => {
		if (!localStorage.getItem('zatiaras_session_revision'))
			localStorage.setItem('zatiaras_session_revision', 'compiled-offline-cash-revision');
		localStorage.setItem('selectedBranch', 'samarinda');
	});
	await context.route('**/api/pos/kiosk', async (route) => {
		// A fulfilled test route otherwise responds even when Chromium is offline.
		if (disconnected) return route.abort('internetdisconnected');
		const request = route.request();
		if (request.method() === 'GET') {
			const expiresAt = Date.now() + 3600000;
			return route.fulfill({
				json: {
					scope: 'operasional',
					branch: 'samarinda',
					userId: 'compiled-cashier',
					username: 'Kasir Uji',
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
		expect(expectedUserId).toBe('compiled-cashier');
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
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto('/login');
	await expect
		.poll(
			() =>
				page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.active?.state),
			{ timeout: 30_000 }
		)
		.toBe('activated');
	await page.goto('/pos');
	const addDraft = async (tab: typeof page) => {
		await tab.getByRole('button', { name: /(?:Pilih|Tambah) Jus Offline Uji/ }).click();
		await tab.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();
	};
	await addDraft(page);
	await page.close();
	disconnected = true;
	await context.setOffline(true);
	const reopened = await context.newPage();
	await reopened.setViewportSize({ width: 1280, height: 800 });
	await reopened.goto('/pos');
	await expect(reopened.getByRole('main', { name: 'Kasir POS' })).toBeVisible();
	await expect(reopened.getByText('Tanpa koneksi.')).toBeVisible();
	const cash = async (tab: typeof page, name: string, failStorage = false) => {
		await tab.getByRole('button', { name: /^Bayar Rp/ }).click();
		await expect(tab.getByRole('button', { name: 'QRIS', exact: true })).toBeDisabled();
		await expect(tab.getByText(/Tunai saja/)).toBeVisible();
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
		}
		await finish.click();
		await expect(receipt).toContainText('Tersimpan di HP, belum masuk laporan.');
		await expect(receipt.getByRole('button', { name: 'Cetak Struk' })).toHaveCount(0);
	};
	await cash(reopened, 'Uji Pembayaran Tunai', true);
	await reopened.close();
	const finalTab = await context.newPage();
	await finalTab.setViewportSize({ width: 1280, height: 800 });
	await finalTab.goto('/pos');
	await expect(finalTab.getByText(/1 transaksi tersimpan di HP/)).toBeVisible();
	await addDraft(finalTab);
	await cash(finalTab, 'Uji Perlu Diperiksa');
	await finalTab
		.getByRole('dialog', { name: 'Transaksi Tersimpan' })
		.getByRole('button', { name: 'Kembali ke Kasir' })
		.click();
	expect(attempts).toHaveLength(0);
	disconnected = false;
	await context.setOffline(false);
	await expect(finalTab.getByText('1 transaksi perlu diperiksa')).toBeVisible({ timeout: 45_000 });
	await finalTab.getByText('1 transaksi perlu diperiksa').click();
	await expect(finalTab.getByText(/Shift aktif sudah berubah/)).toBeVisible();
	expect(attempts).toHaveLength(3);
	expect(attempts[0]).toBe(attempts[1]);
	expect(attempts[2]).not.toBe(attempts[0]);
	expect(saved.size).toBe(1);
});
