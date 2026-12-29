import { expect, test } from '@playwright/test';
import { gotoHydrated } from '../helpers';
import {
	openPrinterSettings,
	exercisePrinter,
	mockSettingsSession,
	expectOnlyNotificationRegistration
} from './support';

export function registerReceiptsAndMenus() {
	test('receipt preview recovers from a canvas failure', async ({ page }) => {
		await openPrinterSettings(page);
		await page.evaluate(() => {
			const original = HTMLCanvasElement.prototype.getContext;
			Object.defineProperty(window, 'restoreReceiptCanvas', {
				value: () => {
					HTMLCanvasElement.prototype.getContext = original;
				}
			});
			HTMLCanvasElement.prototype.getContext = (() => null) as typeof original;
		});
		await page.getByRole('button', { name: 'Tampilan Struk', exact: true }).click();
		await expect(page.getByRole('alert')).toContainText('Browser tidak dapat merender struk');
		await page.evaluate(() =>
			(window as unknown as { restoreReceiptCanvas: () => void }).restoreReceiptCanvas()
		);
		await page.getByRole('button', { name: 'Coba lagi', exact: true }).click();
		await expect(page.getByTestId('receipt-preview')).toBeVisible();
	});

	test('receipt printer settings report blocked storage', async ({ page }) => {
		await openPrinterSettings(page);
		const errors: string[] = [];
		page.on('pageerror', (error) => errors.push(error.message));
		await page.evaluate(() => {
			const original = Storage.prototype.setItem;
			Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
				if (key === 'pos_printer_config')
					throw new DOMException('Blocked fixture', 'QuotaExceededError');
				return original.call(this, key, value);
			};
		});
		await page.getByRole('button', { name: 'Koneksi Printer POS', exact: true }).click();
		// Every choice saves at once; a blocked save reports it and restores the stored choice,
		// so click (not check, which insists the box stays checked).
		await page.locator('input[value="server"]').click();
		await expect(
			page.getByText('Pengaturan printer tidak dapat disimpan.', { exact: false })
		).toBeVisible();
		await expect(page.locator('input[value="server"]')).not.toBeChecked();
		expect(errors).toEqual([]);
	});

	test('receipt Android method reports unsupported desktop instead of claiming print success', async ({
		page
	}) => {
		await openPrinterSettings(page);
		await page.getByRole('button', { name: 'Tampilan Struk', exact: true }).click();
		await page.getByRole('button', { name: 'Cetak contoh ini', exact: true }).click();
		await expect(
			page.getByText('Metode Aplikasi Android membutuhkan perangkat Android', { exact: false })
		).toBeVisible();
		await expect(page.getByRole('button', { name: 'Cetak contoh ini', exact: true })).toBeEnabled();
	});

	test('receipt server times out and releases loading state', async ({ page }) => {
		await openPrinterSettings(page);
		await page.clock.install({ time: new Date('2026-10-20T04:00:00.000Z') });
		await page.evaluate(() => {
			const state = { sockets: 0, requests: 0, sent: 0 };
			Object.defineProperty(window, 'receiptTimeoutState', { value: state });
			class HangingSocket {
				onopen = null;
				onclose = null;
				onerror = null;
				constructor() {
					state.sockets++;
				}
				send() {
					state.sent++;
				}
				close() {
					this.onclose = null;
				}
			}
			Object.defineProperty(window, 'WebSocket', { configurable: true, value: HangingSocket });
			const original = window.fetch.bind(window);
			window.fetch = (input, init) => {
				if (!String(input).includes(':40213/')) return original(input, init);
				state.requests++;
				return new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener(
						'abort',
						() => reject(new DOMException('Fixture timeout', 'AbortError')),
						{ once: true }
					);
				});
			};
		});
		const state = () =>
			page.evaluate(
				() =>
					(
						window as unknown as {
							receiptTimeoutState: { sockets: number; requests: number; sent: number };
						}
					).receiptTimeoutState
			);
		await page.getByRole('button', { name: 'Koneksi Printer POS', exact: true }).click();
		await page.locator('input[value="server"]').check();
		await page.getByRole('button', { name: 'Tampilan Struk', exact: true }).click();
		const button = page.getByRole('button', { name: 'Cetak contoh ini', exact: true });
		await expect(button).toBeEnabled();
		await button.click();
		await expect.poll(async () => (await state()).sockets).toBe(1);
		await page.clock.runFor(5_001);
		await expect.poll(async () => (await state()).sockets).toBe(2);
		await page.clock.runFor(5_001);
		await expect.poll(async () => (await state()).requests).toBe(0);
		await expect(
			page.getByText('Server printer lokal tidak merespons.', { exact: false })
		).toBeVisible();
		await expect(button).toBeEnabled();
		expect((await state()).sent).toBe(0);
	});

	for (const paperSize of ['58mm', '80mm'] as const) {
		for (const method of ['usb', 'bluetooth', 'server'] as const) {
			test(`receipt renderer preserves pixels, logo, wrapping and paper for ${method} ${paperSize}`, async ({
				page
			}) => {
				const result = await exercisePrinter(page, method, paperSize);
				expect(result.error).toBe('');
				expect(result.wireParity).toBe(true);
				expect(result.pixelParity).toBe(true);
				expect(result.orderNumberProminent).toBe(true);
				expect(result.logoInk).toBe(true);
				expect(result.overflow).toBe(0);
				expect(result.width).toBe(paperSize === '80mm' ? 576 : 384);
				expect(result.paperMatches).toBe(true);
				expect(result.unsafeHtml).toBe(false);
				if (method !== 'server')
					expect(result.maxChunk).toBeLessThanOrEqual(method === 'usb' ? 4096 : 20);
			});
		}
	}

	for (const failure of ['partial', 'stall', 'concurrent'] as const) {
		test(`receipt USB handles ${failure} without silent loss or duplicate print`, async ({
			page
		}) => {
			const result = await exercisePrinter(page, 'usb', '58mm', failure);
			if (failure === 'stall') {
				expect(result.error).toContain('Pengiriman USB tidak lengkap');
				expect(result.closed).toBe(true);
			} else {
				expect(result.error).toBe('');
				expect(result.wireParity).toBe(true);
			}
			if (failure === 'concurrent')
				expect(result.concurrentError).toContain('Pencetakan masih berlangsung');
		});
	}

	for (const method of ['bluetooth', 'usb'] as const) {
		test(`receipt ${method} still prints when the remembered printer name cannot be saved`, async ({
			page
		}) => {
			const result = await exercisePrinter(page, method, '58mm', 'blocked-storage');
			expect(result.error).toBe('');
			expect(result.wireParity).toBe(true);
		});
	}

	for (const failure of ['pre-send', 'post-send', 'flushed-close'] as const) {
		test(`receipt server handles ${failure} without uncertain automatic retries`, async ({
			page
		}) => {
			const result = await exercisePrinter(page, 'server', '58mm', failure);
			if (failure === 'pre-send') {
				expect(result.error).toContain('Server printer lokal tidak merespons');
				expect(result.sockets).toBe(2);
				expect(result.httpRequests).toBe(0);
			} else if (failure === 'flushed-close') {
				// A server that closes right after reading the job printed it: no error, no resend.
				expect(result.error).toBe('');
				expect(result.sockets).toBe(1);
				expect(result.httpRequests).toBe(0);
				expect(result.wireParity).toBe(true);
			} else {
				expect(result.error).toContain('Periksa struk sebelum mencetak ulang');
				expect(result.sockets).toBe(1);
				expect(result.httpRequests).toBe(0);
			}
			expect(result.messages).toBe(failure === 'pre-send' ? 0 : 1);
		});
	}

	for (const width of [1440, 320]) {
		test(`receipt preview uses renderer, changes paper and fits viewport ${width}`, async ({
			page
		}) => {
			await page.setViewportSize({ width, height: 900 });
			await openPrinterSettings(page);
			await page.locator('#nama-toko').fill('Zatiaras Cabang Pengujian Nama Panjang');
			await page.locator('#alamat').fill('Alamat cabang panjang '.repeat(8));
			await page.getByRole('button', { name: 'Tampilan Struk', exact: true }).click();
			const preview = page.getByTestId('receipt-preview');
			await expect(preview).toBeVisible();
			await expect(preview).toHaveAttribute('width', '384');
			// The default print-intent helper can only print a picture, so the text mode is offered disabled.
			await expect(page.getByRole('radio', { name: /^Teks printer/ })).toBeDisabled();
			await expect(page.getByRole('radio', { name: /^Gambar/ })).toBeChecked();
			await preview.screenshot({ path: test.info().outputPath(`receipt-${width}-58mm-paper.png`) });
			const first = await preview.getAttribute('src');
			await page.getByRole('radio', { name: /^80 mm/ }).check();
			await expect(preview).toHaveAttribute('width', '576');
			expect(await preview.getAttribute('src')).not.toBe(first);
			const text = page.getByTestId('receipt-text');
			await expect(text).toContainText('Rp39.000');
			await expect(text).toContainText('Rp11.000');
			await expect(text).toContainText(/NOMOR PESANAN\s*007/);
			await preview.screenshot({ path: test.info().outputPath(`receipt-${width}-80mm-paper.png`) });
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
			).toBe(true);
			await page.screenshot({
				path: test.info().outputPath(`receipt-${width}-80mm.png`),
				fullPage: true
			});
		});
	}

	for (const viewport of [
		{ name: 'desktop', width: 1440, height: 900, columns: 4 },
		{ name: 'tablet', width: 820, height: 1180, columns: 2 },
		{ name: 'mobile', width: 390, height: 844, columns: 1 },
		{ name: 'small mobile', width: 320, height: 740, columns: 1 }
	]) {
		test(`settings keep four balanced menus and owner access (${viewport.name})`, async ({
			page
		}) => {
			await page.setViewportSize(viewport);
			const writes = await mockSettingsSession(page);
			await gotoHydrated(page, '/pengaturan', 'h2:text-is("Pemilik Kios")');
			const manageBusiness = page.getByRole('link', { name: 'Kelola usaha', exact: true });
			await expect(manageBusiness).toBeVisible();
			await expect(manageBusiness).toHaveAttribute('href', '/pengaturan/pemilik');

			const menus = page.getByRole('navigation', { name: 'Menu pengaturan', exact: true });
			const items = menus.locator('a, button');
			await expect(menus.getByRole('link')).toHaveCount(3);
			await expect(menus.getByRole('button')).toHaveCount(1);
			await expect(items).toHaveCount(4);
			await expect(items).toHaveText([
				/Antrean.*Notifikasi/,
				/Pengaturan Printer.*Thermal/,
				/Riwayat.*Hari Ini/,
				/Install PWA.*App Offline/
			]);
			await expect(menus.getByRole('link', { name: 'Kelola usaha' })).toHaveCount(0);
			await expect(menus.getByRole('button', { name: /^Install PWA/ })).toBeEnabled();
			const bounds = await items.evaluateAll((elements) =>
				elements.map((element) => {
					const { x, y, width, height } = element.getBoundingClientRect();
					return { x, y, width, height };
				})
			);
			expect(new Set(bounds.map(({ x }) => Math.round(x))).size).toBe(viewport.columns);
			expect(new Set(bounds.map(({ y }) => Math.round(y))).size).toBe(4 / viewport.columns);
			for (const item of bounds) {
				expect(Math.abs(item.width - bounds[0].width)).toBeLessThan(1);
				expect(Math.abs(item.height - bounds[0].height)).toBeLessThan(1);
				expect(item.height).toBeGreaterThanOrEqual(44);
			}
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
			).toBe(true);
			await page.screenshot({
				path: test.info().outputPath(`settings-${viewport.name.replaceAll(' ', '-')}.png`),
				fullPage: true
			});

			await manageBusiness.focus();
			await page.keyboard.press('Enter');
			await expect(page).toHaveURL(/\/pengaturan\/pemilik$/);
			expectOnlyNotificationRegistration(writes);
		});
	}

	test('cashier settings preserve menu actions without owner access', async ({ page }) => {
		const writes = await mockSettingsSession(page, 'kasir');
		await gotoHydrated(page, '/pengaturan', 'h2:text-is("Kasir Kios")');
		await expect(page.getByRole('heading', { name: 'Kasir Kios', exact: true })).toBeVisible();
		await expect(page.getByRole('link', { name: 'Kelola usaha', exact: true })).toHaveCount(0);
		const menus = page.getByRole('navigation', { name: 'Menu pengaturan', exact: true });
		await expect(menus.getByRole('link')).toHaveCount(3);
		await expect(menus.getByRole('button')).toHaveCount(1);
		const install = menus.getByRole('button', { name: /^Install PWA/ });
		await expect(install).toBeEnabled();
		await page.locator('pwa-install').evaluate((element) => {
			Object.defineProperty(element, 'showDialog', {
				value: () => element.setAttribute('data-install-requested', 'true'),
				configurable: true
			});
		});
		await install.click();
		await expect(page.locator('pwa-install')).toHaveAttribute('data-install-requested', 'true');

		await page.getByRole('button', { name: 'Logout', exact: true }).click();
		const logout = page.getByRole('dialog', { name: 'Konfirmasi Logout', exact: true });
		await expect(logout).toBeVisible();
		await logout.getByRole('button', { name: 'Batal', exact: true }).click();
		await expect(logout).toBeHidden();
		expectOnlyNotificationRegistration(writes);

		for (const [menu, path] of [
			['Antrean', '/pengaturan/antrean'],
			['Pengaturan Printer', '/pengaturan/printer'],
			['Riwayat', '/pengaturan/riwayat']
		]) {
			await gotoHydrated(page, '/pengaturan', 'h2:text-is("Kasir Kios")');
			await expect(page.getByRole('heading', { name: 'Kasir Kios', exact: true })).toBeVisible();
			await page
				.getByRole('navigation', { name: 'Menu pengaturan', exact: true })
				.getByRole('link', { name: new RegExp(`^${menu}`) })
				.click();
			await expect(page).toHaveURL(new RegExp(`${path}$`));
		}
		expectOnlyNotificationRegistration(writes);
	});

	test('security settings render, validate PIN locally, and save locked pages once', async ({
		page
	}) => {
		const writes = await mockSettingsSession(page);
		await gotoHydrated(page, '/pengaturan/pemilik/gantikeamanan', 'text=Kredensial Akun');

		// Field PIN lama hanya muncul setelah mount() memuat pengaturan: penanda hidrasi.
		await expect(page.getByPlaceholder('PIN lama (4 angka)')).toBeVisible({ timeout: 15000 });

		// Kredensial: tab Kasir menampilkan form kasir; kembali ke Pemilik.
		await page.getByText('Akun Kasir', { exact: true }).click();
		await expect(page.getByPlaceholder('Masukkan password kasir saat ini')).toBeVisible();
		await page.getByText('Akun Pemilik', { exact: true }).click();
		await expect(page.getByPlaceholder('Masukkan password saat ini')).toBeVisible();

		// PIN: konfirmasi tidak cocok ditolak di klien tanpa request.
		await page.getByPlaceholder('PIN lama (4 angka)').fill('2580');
		await page.getByPlaceholder('PIN baru (4 angka)').fill('1357');
		await page.getByPlaceholder('Ulangi PIN (4 angka)').fill('1358');
		await page.getByPlaceholder('Ulangi PIN (4 angka)').press('Enter');
		await expect(page.getByText('Konfirmasi PIN tidak cocok.')).toBeVisible();
		expect(writes.filter((w) => w.url.includes('/api/pin'))).toHaveLength(0);

		// Lupa PIN: tab Lupa PIN mengirim POST /api/pin dengan password pemilik tanpa perlu PIN lama.
		await page.getByRole('tab', { name: 'Lupa PIN' }).click();
		await expect(page.getByPlaceholder('Masukkan password login pemilik')).toBeVisible();
		await page.getByPlaceholder('Masukkan password login pemilik').fill('pass-pemilik');
		await page.getByPlaceholder('PIN baru (4 angka)').fill('2468');
		await page.getByPlaceholder('Ulangi PIN (4 angka)').fill('2468');
		await page.getByRole('button', { name: 'Buat PIN Baru' }).click();
		await expect.poll(() => writes.filter((w) => w.url.includes('/api/pin')).length).toBe(1);
		const pinResetWrite = writes.find((w) => w.url.includes('/api/pin'));
		expect(pinResetWrite?.method).toBe('POST');
		expect(pinResetWrite?.body).toEqual({ ownerPassword: 'pass-pemilik', newPin: '2468' });
		await expect(page.getByText('PIN baru berhasil dibuat!')).toBeVisible();

		// Halaman terkunci: status awal dari server dikirim ulang tepat sekali.
		await page.getByRole('button', { name: 'Simpan Pengaturan Halaman' }).click();
		await expect.poll(() => writes.filter((w) => w.url.includes('/api/pengaturan')).length).toBe(1);
		expect(JSON.stringify(writes.find((w) => w.url.includes('/api/pengaturan'))?.body)).toContain(
			'"halaman_terkunci":["catat"]'
		);
		await expect(page.getByText('Pengaturan halaman terkunci berhasil disimpan!')).toBeVisible();
	});
}
