import { expect, test, type Route } from '@playwright/test';
import { ownerUsernameForTest } from '../helpers';
import { observePosNavigation, installOfflineKiosk } from './support';

export function registerCoordinatedReplay() {
	test('compiled offline launch keeps the same coordinated POS and replays offline cash safely', async ({
		page,
		context
	}) => {
		const username = ownerUsernameForTest(test.info().title);
		const password = process.env.UAT_PASSWORD;
		if (!password) throw new Error('Fixture akun uji tidak tersedia');
		const kiosk = await installOfflineKiosk(context, username);
		const { attempts, saved } = kiosk;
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
					page.evaluate(
						async () => (await navigator.serviceWorker.getRegistration())?.active?.state
					),
				{ timeout: 30_000 }
			)
			.toBe('activated');
		await page.goto('/pos');
		const cashier = page.getByRole('main', { name: 'Kasir POS' });
		await expect(cashier).toBeVisible();
		await expect(cashier.getByRole('button', { name: 'Aneka Jus', exact: true })).toHaveCount(0);
		kiosk.category = { id: 'juice-category', nama: 'Aneka Jus' };
		await page.evaluate(() => window.dispatchEvent(new Event('online')));
		await expect(cashier.getByRole('button', { name: 'Aneka Jus', exact: true })).toBeVisible();
		await cashier.getByRole('button', { name: 'Aneka Jus', exact: true }).click();
		await expect(
			cashier.getByRole('button', { name: /(?:Pilih|Tambah) Jus Offline Uji/ })
		).toBeVisible();
		await expect(cashier.getByRole('link', { name: 'Antrean', exact: true })).toHaveCount(0);
		kiosk.category = null;
		await page.evaluate(() => window.dispatchEvent(new Event('online')));
		await expect(cashier.getByRole('button', { name: 'Aneka Jus', exact: true })).toHaveCount(0);
		await expect(
			cashier.getByRole('button', { name: /(?:Pilih|Tambah) Jus Offline Uji/ })
		).toBeVisible();
		kiosk.hasAddon = true;
		await page.evaluate(() => window.dispatchEvent(new Event('online')));
		await cashier.getByRole('button', { name: /(?:Pilih|Tambah) Jus Offline Uji/ }).click();
		await expect(page.getByRole('button', { name: /Jumbo/ })).toBeDisabled();
		kiosk.jumbo = 18_000;
		await page.evaluate(() => window.dispatchEvent(new Event('online')));
		await expect(page.getByRole('button', { name: /Jumbo/ })).toBeEnabled();
		await page.getByRole('button', { name: /Jumbo/ }).click();
		await expect(page.getByRole('button', { name: 'Tambah Rp 18.000', exact: true })).toBeVisible();
		kiosk.jumbo = null;
		await page.evaluate(() => window.dispatchEvent(new Event('online')));
		await expect(page.getByRole('button', { name: /Jumbo/ })).toBeDisabled();
		await page.getByRole('button', { name: /Madu/ }).click();
		await expect(page.getByRole('button', { name: 'Tambah Rp 11.000', exact: true })).toBeVisible();
		kiosk.hasAddon = false;
		await page.evaluate(() => window.dispatchEvent(new Event('online')));
		await expect(page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true })).toBeVisible();
		await page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();
		await cashier.getByRole('button', { name: /(?:Pilih|Tambah) Jus Offline Uji/ }).click();
		kiosk.price = 15_000;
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
		kiosk.price = 10_000;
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
			if (kiosk.disconnected) return route.abort('internetdisconnected');
			return route.continue();
		};
		await page.route('**/api/session', check);
		const sessionRead = page.waitForRequest(
			(req) => new URL(req.url()).pathname === '/api/session'
		);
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
		kiosk.disconnected = true;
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
			await expect(
				summary.getByRole('heading', { name: 'Data terakhir saat online' })
			).toBeVisible();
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
		kiosk.disconnected = false;
		kiosk.branch = 'berau';
		await context.setOffline(false);
		// A different authenticated branch must not pick up the old POS snapshot or queue.
		await expect
			.poll(() => page.evaluate(() => localStorage.getItem('zatiaras_pos_snapshot_v1')))
			.toBeNull();
		expect(attempts).toHaveLength(0);
		await context.setOffline(true);
		kiosk.branch = 'samarinda';
		await context.setOffline(false);
		await expect.poll(() => attempts.length, { timeout: 45_000 }).toBe(3);
		await expect(page).toHaveURL(/\/$/);
		const reconnectProbe = await observePosNavigation(page);
		try {
			kiosk.disconnected = true;
			await context.setOffline(true);
			const report = await context.newPage();
			await report.goto('/laporan');
			await expect(report.getByText('1 transaksi perlu diperiksa di Kasir.')).toBeVisible();
			await expect(report.getByText('Transaksi tersimpan di HP ini')).toHaveCount(0);
			await expect(report.getByText('Perkiraan sementara · bukan laporan resmi')).toHaveCount(0);
			await report.close();
			kiosk.disconnected = false;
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
		kiosk.getStatus = 503;
		await page.evaluate(() => window.dispatchEvent(new Event('online')));
		await expect(page.getByText('Mode lokal', { exact: true })).toBeVisible();
		for (const status of [429, 500, 503]) {
			kiosk.getStatus = status;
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
		kiosk.price = 15_000;
		kiosk.getStatus = 200;
		await page.evaluate(() => window.dispatchEvent(new Event('online')));
		const changedPrice = page.getByText(/Harga .* berubah dari Rp10\.000 menjadi Rp15\.000/);
		await expect(changedPrice).toBeVisible();
		await expect(confirmQris).toHaveCount(0);
		// An HTTP outage must not let a restored draft bypass the same check.
		kiosk.getStatus = 503;
		await page.goto('/pos/bayar');
		await expect(changedPrice).toBeVisible();
		for (const name of ['Tunai', 'QRIS'])
			await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
		expect(attempts).toHaveLength(3);
		await page.getByRole('link', { name: 'Kembali ke Kasir' }).click();
		await expect(page.getByRole('main', { name: 'Kasir POS' })).toBeVisible();
		// Restore the original menu for the existing draft without replacing or duplicating its item.
		kiosk.price = 10_000;
		kiosk.getStatus = 200;
		await page.goto('/pos');
		await expect(page.getByRole('main', { name: 'Kasir POS' })).toBeVisible();
		kiosk.getStatus = 503;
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
		kiosk.getStatus = 403;
		await page.evaluate(() => window.dispatchEvent(new Event('online')));
		await expect(page.getByText('Kasir belum tersedia', { exact: true })).toBeVisible();
		await expect(page.getByRole('main', { name: 'Kasir POS' })).toHaveCount(0);
		await expect
			.poll(() => page.evaluate((key) => localStorage.getItem(key), snapshotKey))
			.toBeNull();
		kiosk.getStatus = 503;
		await page.goto('/pos');
		await expect(page.getByText('Kasir belum tersedia', { exact: true })).toBeVisible();
	});
}
