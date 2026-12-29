import { expect, test } from '@playwright/test';
import { loginAsOwner } from '../helpers';
import { selectTab } from '../antreanHelpers';

export function registerQueueViews() {
	test('cashier prints the saved web receipt directly from the queue', async ({ page }) => {
		await loginAsOwner(page);
		await page.setViewportSize({ width: 320, height: 800 });
		await page.evaluate(() => {
			localStorage.setItem(
				'pos_printer_config',
				JSON.stringify({
					method: 'server',
					paperSize: '58mm',
					printMode: 'text'
				})
			);
		});
		const key = 'kiosk:web:ZT-ABC234';
		const waktu = new Date().toISOString();
		await page.route('**/api/antrean/web', (route) =>
			route.fulfill({
				json: {
					ok: true,
					data: {
						enabled: true,
						unavailable: false,
						orders: [],
						contacts: { 'ZT-ABC234': '6281234567890' }
					}
				}
			})
		);
		let receiptReady = false;
		const jobs: string[] = [];
		await page.routeWebSocket('ws://localhost:40213/', (socket) => {
			socket.onMessage((message) => jobs.push(String(message)));
		});
		await page.route('**/api/antrean?*', async (route) => {
			const state = new URL(route.request().url()).searchParams.get('state');
			await route.fulfill({
				json: {
					ok: true,
					data: {
						items:
							state === 'processing' || state === 'done'
								? [
										{
											idempotency_key: key,
											buku_kas_id: 'receipt-web',
											nomor_harian: 42,
											nominal: 22000,
											nama_pelanggan: 'Pembeli uji',
											waktu,
											preparation_state: state,
											items: [{ nama: 'Nama pada antrean', jumlah: 1, tambahan: [] }]
										}
									]
								: [],
						nextCursor: null,
						hasMore: false,
						counts: { pending: 0, processing: 1, done: 1 },
						pending_count: 1
					}
				}
			});
		});
		await page.route('**/api/pos/history?*', async (route) => {
			const params = new URL(route.request().url()).searchParams;
			expect(params.get('idempotency_key')).toBe(key);
			expect(params.get('branch')).toBe('samarinda');
			await route.fulfill({
				json: receiptReady
					? [
							{
								id: 'receipt-web',
								waktu,
								nomor_harian: 42,
								idempotency_key: key,
								sumber: 'pos',
								tipe: 'in',
								nominal: 22000,
								receipt_snapshot: JSON.stringify({
									schema_version: 1,
									items: [
										{
											nama: 'Jus dari struk',
											jumlah: 1,
											harga: 22000,
											nominal: 22000,
											harga_dasar: 22000,
											total_tambahan: 0
										}
									],
									total_amount: 22000,
									total_qty: 1,
									metode_bayar: 'non-tunai',
									committed_at: waktu,
									settings: { nama_toko: 'Zatiaras Juice' }
								})
							}
						]
					: []
			});
		});
		await page.goto('/antrean');
		const printButton = page.getByRole('button', { name: 'Cetak struk', exact: true });
		await expect(printButton).toHaveCount(0);
		await selectTab(page, 'Diproses');
		const contact = page.getByRole('link', { name: 'WhatsApp', exact: true });
		await expect(contact).toHaveAttribute(
			'href',
			'https://wa.me/6281234567890?text=' +
				encodeURIComponent(
					'Halo, Kak! Kami dari Zatiaras Juice. Mohon izin mengonfirmasi pesanan Kakak dengan kode ZT-ABC234.'
				)
		);
		await printButton.click();
		await expect(
			page.getByText('Struk belum tersedia. Muat ulang antrean lalu coba lagi.')
		).toBeVisible();
		expect(jobs).toHaveLength(0);

		receiptReady = true;
		await printButton.click();
		await expect.poll(() => jobs.length).toBe(1);
		const payload = jobs[0].match(/^intent:base64,([^#]+)#/)?.[1];
		expect(Buffer.from(payload ?? '', 'base64').toString('latin1')).toContain('Jus dari struk');
		await expect(page).toHaveURL(/\/antrean/);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
			320
		);

		await selectTab(page, 'Selesai');
		await expect(contact).toBeVisible();
		await printButton.click();
		await expect.poll(() => jobs.length).toBe(2);
		expect(jobs[1]).toBe(jobs[0]);
	});

	test('queue defaults to Masuk with wider tabs and badges only for active orders', async ({
		page
	}) => {
		await loginAsOwner(page);
		let counts = { pending: 123, processing: 7, done: 2 };
		await page.route('**/api/antrean?*', async (route) => {
			await route.fulfill({
				json: {
					ok: true,
					data: {
						items: [],
						nextCursor: null,
						hasMore: false,
						pending_count: counts.pending + counts.processing,
						counts
					}
				}
			});
		});
		await page.goto('/antrean');
		const incoming = page.getByRole('tab', { name: 'Masuk', exact: true });
		const processing = page.getByRole('tab', { name: 'Diproses', exact: true });
		const done = page.getByRole('tab', { name: 'Selesai', exact: true });
		await expect(incoming).toHaveAttribute('aria-selected', 'true');
		await expect(incoming.getByTestId('queue-tab-count')).toHaveText('123');
		await expect(processing.getByTestId('queue-tab-count')).toHaveText('7');
		await expect(done.getByTestId('queue-tab-count')).toHaveCount(0);
		await expect(incoming).toHaveAccessibleDescription('123');
		await expect(processing).toHaveAccessibleDescription('7');
		await expect(done).toHaveAccessibleDescription('');
		for (const width of [320, 390, 600, 768, 1280]) {
			await page.setViewportSize({ width, height: 800 });
			const tablist = page.getByRole('tablist', { name: 'Status pesanan' });
			const controlsWidth = await tablist
				.locator('..')
				.evaluate((el) => el.getBoundingClientRect().width);
			const tablistWidth = await tablist.evaluate((el) => el.getBoundingClientRect().width);
			const previousWidth = width < 640 ? controlsWidth - 96 : Math.min(384, controlsWidth - 96);
			expect(Math.abs(tablistWidth - previousWidth * 1.05)).toBeLessThan(1);
			// Kolom tengah 1,05× tidak boleh mendorong halaman melebar melewati viewport.
			expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
				width
			);
			await expect(done.getByTestId('queue-tab-count')).toHaveCount(0);
			for (const tab of [incoming, processing]) {
				const badge = tab.getByTestId('queue-tab-count');
				await expect(badge).toBeVisible();
				const bounds = await tab.boundingBox();
				const badgeBounds = await badge.boundingBox();
				expect(bounds).not.toBeNull();
				expect(badgeBounds).not.toBeNull();
				expect(badgeBounds!.x).toBeGreaterThanOrEqual(bounds!.x);
				expect(badgeBounds!.x + badgeBounds!.width).toBeLessThanOrEqual(bounds!.x + bounds!.width);
			}
			await page.screenshot({ path: test.info().outputPath(`queue-tabs-${width}.png`) });
		}
		await selectTab(page, 'Selesai');
		await page.goto('/');
		await page.goto('/antrean');
		await expect(incoming).toHaveAttribute('aria-selected', 'true');
		counts = { pending: 0, processing: 1, done: 0 };
		await page.getByRole('button', { name: 'Muat ulang Antrean', exact: true }).click();
		await expect(incoming.getByTestId('queue-tab-count')).toHaveCount(0);
		await expect(processing.getByTestId('queue-tab-count')).toHaveText('1');
		await expect(done.getByTestId('queue-tab-count')).toHaveCount(0);
	});

	test('web orders refresh on branch events across tabs, reconnect and manual reload', async ({
		page
	}) => {
		await loginAsOwner(page);
		let signal: (() => void) | undefined;
		await page.routeWebSocket('**/api/realtime?*', (socket) => {
			signal = () => socket.send(JSON.stringify({ table: 'web_orders', action: 'sync' }));
		});
		let waiting = false;
		await page.route('**/api/antrean/web', async (route) => {
			const orders = waiting
				? [
						{
							id: 'ZT-ABC234',
							name: 'Pesanan uji daring',
							whatsapp: '6281234567890',
							state: 'AWAITING_CASHIER',
							items: [],
							total: 10000,
							uniqueCode: 15,
							payTotal: 10015
						}
					]
				: [];
			await route.fulfill({
				json: { ok: true, data: { enabled: true, unavailable: false, orders } }
			});
		});
		await page.route('**/api/antrean?*', async (route) => {
			await route.fulfill({
				json: {
					ok: true,
					data: {
						items: [],
						hasMore: false,
						nextCursor: null,
						pending_count: 0,
						counts: { pending: 0, processing: 0, done: 0 }
					}
				}
			});
		});
		await page.goto('/antrean');
		const panel = page.getByRole('region', { name: 'Pesanan web menunggu kasir' });
		const empty = page.getByText('Belum ada pesanan masuk', { exact: true });
		await expect(empty).toBeVisible();
		await expect(panel).toHaveCount(0);
		await expect.poll(() => Boolean(signal)).toBe(true);
		await selectTab(page, 'Diproses');
		waiting = true;
		signal!();
		const masuk = page.getByRole('tab', { name: 'Masuk', exact: true });
		await expect(masuk.getByTestId('queue-tab-count')).toHaveText('1', { timeout: 4000 });
		await expect(masuk).toHaveAttribute('aria-selected', 'false');
		await selectTab(page, 'Masuk');
		const card = page.getByTestId('web-order-card');
		await expect(card).toContainText('ZT-ABC234');
		await expect(card.getByRole('link', { name: 'WhatsApp', exact: true })).toHaveAttribute(
			'href',
			/^https:\/\/wa\.me\/6281234567890\?text=.*ZT-ABC234/
		);
		await expect(panel).toBeVisible();
		await expect(panel.getByText('Pesanan web menunggu kasir')).toHaveCount(0);
		await expect(empty).toHaveCount(0);
		const header = await page.locator('.page-header').boundingBox();
		const section = await panel.boundingBox();
		expect(section!.y).toBeGreaterThanOrEqual(header!.y + header!.height);
		waiting = false;
		await page.evaluate(() => window.dispatchEvent(new Event('realtime-connected')));
		await expect(card).toHaveCount(0, { timeout: 4000 });
		await expect(empty).toBeVisible();
		await expect(panel).toHaveCount(0);
		waiting = true;
		await page.getByRole('button', { name: 'Muat ulang Antrean', exact: true }).click();
		await expect(card).toBeVisible({ timeout: 4000 });
		await page.setViewportSize({ width: 360, height: 800 });
		await expect(card).toBeVisible();
		expect(await card.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
		const mobileHeader = await page.locator('.page-header').boundingBox();
		const mobileCard = await card.boundingBox();
		expect(mobileCard!.y).toBeGreaterThanOrEqual(mobileHeader!.y + mobileHeader!.height);
	});

	test('outlet order sends the checked QRIS amount only after cashier confirmation', async ({
		page
	}) => {
		await loginAsOwner(page);
		const order = {
			id: 'ZT-OUT222',
			name: 'Pelanggan outlet',
			channel: 'KIOSK',
			state: 'AWAITING_CASHIER',
			items: [{ menuItemId: 'm1', name: 'Jus Jeruk', qty: 1 }],
			total: 15000,
			uniqueCode: 0,
			payTotal: 15000
		};
		const acceptCalls: unknown[] = [];
		await page.route('**/api/antrean/web', async (route) => {
			await route.fulfill({
				json: {
					ok: true,
					data: { enabled: true, unavailable: false, orders: acceptCalls.length ? [] : [order] }
				}
			});
		});
		await page.route(`**/api/antrean/web/${order.id}/terima`, async (route) => {
			acceptCalls.push(route.request().postDataJSON());
			await route.fulfill({ json: { ok: true } });
		});
		await page.goto('/antrean');
		const card = page.getByTestId('web-order-card').filter({ hasText: order.id });
		await expect(card).toContainText('Di outlet');
		await expect(card).not.toContainText('kode unik');
		const accept = card.getByRole('button', { name: 'Cek QRIS dan terima' });

		const dismissed = page.waitForEvent('dialog').then(async (dialog) => {
			await dialog.dismiss();
			return dialog.message();
		});
		await accept.click();
		const confirmation = await dismissed;
		expect(confirmation).toContain(order.id);
		expect(confirmation).toContain('di depan kasir');
		expect(confirmation).toContain('nomor referensi');
		await expect(card).toBeVisible();
		expect(acceptCalls).toEqual([]);

		page.once('dialog', (dialog) => dialog.accept());
		await accept.click();
		await expect(card).toHaveCount(0);
		expect(acceptCalls).toEqual([{ verifiedKioskPayTotal: order.payTotal }]);
	});

	test('group review stays in Masuk and uses the review route before payment', async ({ page }) => {
		await loginAsOwner(page);
		const order = {
			id: 'ZT-GRP222',
			name: 'Rombongan Kalimantan',
			state: 'PENDING_APPROVAL',
			pickupNote: '18 Desember 2026, 15.00 WITA',
			group: { whatsapp: '6281234567890', pickupAt: 1797577200000, retryPayment: false },
			items: [{ menuItemId: 'm1', name: 'Jus Jeruk', qty: 25 }],
			total: 375000,
			uniqueCode: 0,
			payTotal: 375000
		};
		let available = true;
		const reviewCalls: unknown[] = [];
		await page.route('**/api/antrean/web', async (route) => {
			await route.fulfill({
				json: {
					ok: true,
					data: { enabled: true, unavailable: false, orders: available ? [order] : [] }
				}
			});
		});
		await page.route('**/api/antrean/web/ZT-GRP222/tinjau', async (route) => {
			reviewCalls.push(route.request().postDataJSON());
			if (reviewCalls.length === 1) {
				order.group.retryPayment = true;
				await route.fulfill({ status: 502, json: { message: 'QRIS belum tersedia' } });
				return;
			}
			available = false;
			await route.fulfill({ json: { ok: true } });
		});
		await page.goto('/antrean');
		const card = page.getByTestId('web-order-card').filter({ hasText: order.id });
		await expect(card).not.toContainText(order.group.whatsapp);
		await expect(card.getByRole('link', { name: 'WhatsApp', exact: true })).toHaveAttribute(
			'href',
			'https://wa.me/' +
				order.group.whatsapp +
				'?text=' +
				encodeURIComponent(
					'Halo, Kak! Kami dari Zatiaras Juice. Mohon izin mengonfirmasi pesanan Kakak dengan kode ' +
						order.id +
						'.'
				)
		);
		await expect(card).toContainText(order.pickupNote);
		await expect(card.getByRole('button', { name: 'Tolak permintaan' })).toBeVisible();
		await expect(card.getByRole('button', { name: 'Uang masuk, terima' })).toHaveCount(0);
		await card.getByRole('button', { name: 'Setujui pesanan' }).click();
		await expect(card.getByRole('button', { name: 'Coba lagi' })).toBeVisible();
		await expect(card.getByRole('button', { name: 'Tolak permintaan' })).toHaveCount(0);
		await card.getByRole('button', { name: 'Coba lagi' }).click();
		await expect(card).toHaveCount(0);
		await expect(page.getByRole('tab', { name: 'Masuk', exact: true })).toHaveAttribute(
			'aria-selected',
			'true'
		);
		expect(reviewCalls).toEqual([{ to: 'APPROVED' }, { to: 'APPROVED' }]);
	});
}
