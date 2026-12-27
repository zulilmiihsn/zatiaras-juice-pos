import { expect, test } from '@playwright/test';
import { loginAsOwner } from './helpers';
import { checkoutUatOrder, cleanupTransaction, selectTab } from './antreanHelpers';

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
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);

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

test('web order arriving while the browser is offline appears once on reconnect without reload', async ({
	page,
	context
}) => {
	await loginAsOwner(page);
	await page.routeWebSocket('**/api/realtime?*', (socket) => {
		socket.onMessage(() => {});
	});
	let waiting = false;
	let initialLoaded = false;
	let offlineFetches = 0;
	await page.route('**/api/antrean/web', async (route) => {
		if (waiting) offlineFetches += 1;
		else initialLoaded = true;
		const orders = waiting
			? [
					{
						id: 'ZT-OFFLINE1',
						name: 'Pesanan uji offline',
						state: 'AWAITING_CASHIER',
						items: [],
						total: 10000,
						uniqueCode: 16,
						payTotal: 10016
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
	await expect.poll(() => initialLoaded).toBe(true);
	await expect(page.getByText('Belum ada pesanan masuk', { exact: true })).toBeVisible();
	await expect(page.getByRole('region', { name: 'Pesanan web menunggu kasir' })).toHaveCount(0);
	await expect(page.getByTestId('web-order-card')).toHaveCount(0);
	let navigations = 0;
	page.on('framenavigated', (frame) => {
		if (frame === page.mainFrame()) navigations += 1;
	});
	const baselineNavigations = navigations;
	try {
		await context.setOffline(true);
		await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
		waiting = true;
		await page.evaluate(() => window.dispatchEvent(new Event('focus')));
		await expect(page.getByTestId('web-order-card')).toHaveCount(0);
		expect(offlineFetches).toBe(0);
		expect(navigations).toBe(baselineNavigations);
	} finally {
		await context.setOffline(false);
	}
	await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(true);
	const card = page.getByTestId('web-order-card').filter({ hasText: 'ZT-OFFLINE1' });
	await expect(card).toBeVisible({ timeout: 15000 });
	await expect(page.getByTestId('web-order-card')).toHaveCount(1);
	expect(navigations).toBe(baselineNavigations);
});

test('owner checkout appears in Antrean with Indonesian labels', async ({ page }) => {
	await loginAsOwner(page);
	const customer = `UAT Antrean ${Date.now().toString().slice(-6)}`;
	let transactionId = '';
	try {
		const order = await checkoutUatOrder(page, customer);
		transactionId = order.transactionId;

		// Masuk Antrean dari modal sukses. Order checkout langsung ada di Diproses.
		await page.getByRole('button', { name: 'Lihat Antrean', exact: true }).click();
		await expect(page).toHaveURL(/\/antrean/);
		await selectTab(page, 'Diproses');
		const card = page.locator('article', { hasText: customer });
		await expect(card).toBeVisible({ timeout: 30_000 });
		await expect(
			card.getByLabel(`Nomor pesanan ${order.orderLabel}`, { exact: true })
		).toBeVisible();
		await expect(card.getByText(order.orderLabel, { exact: true })).toBeVisible();
		await expect(card.getByText('Hari ini', { exact: true })).toBeVisible();
		await expect(card.getByText('Es Teh UAT', { exact: false })).toBeVisible();
		await expect(card.getByText('Sedikit Gula', { exact: true })).toBeVisible();
		await expect(card.getByText('Tanpa Es', { exact: true })).toBeVisible();
		await expect(card.getByText('less', { exact: true })).toHaveCount(0);
		await expect(card.getByText('no', { exact: true })).toHaveCount(0);
	} finally {
		if (transactionId) await cleanupTransaction(page, transactionId);
	}
});

test('completed order moves to Selesai and can be reopened', async ({ page }) => {
	await loginAsOwner(page);
	const customer = `UAT Antrean ${Date.now().toString().slice(-6)}`;
	let transactionId = '';
	try {
		const order = await checkoutUatOrder(page, customer);
		transactionId = order.transactionId;

		await page.getByRole('button', { name: 'Lihat Antrean', exact: true }).click();
		await expect(page).toHaveURL(/\/antrean/);
		await selectTab(page, 'Diproses');
		const card = page.locator('article', { hasText: customer });
		await expect(card).toBeVisible({ timeout: 30_000 });
		const csrfGuard = await page.evaluate(async (transactionId) => {
			const queueBefore = await fetch('/api/antrean?state=processing&limit=100');
			const before = await queueBefore.json();
			const current = before.data.items.find(
				(row: { transaction_id: string }) => row.transaction_id === transactionId
			);
			const response = await fetch('/api/antrean/status', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					idempotency_key: current.idempotency_key,
					target: 'done',
					expected_revision: current.preparation_revision
				})
			});
			const queueAfter = await fetch('/api/antrean?state=processing&limit=100');
			const payload = await queueAfter.json();
			const item = payload.data.items.find(
				(row: { idempotency_key: string }) => row.idempotency_key === current.idempotency_key
			);
			return {
				status: response.status,
				state: item?.preparation_state,
				revision: item?.preparation_revision
			};
		}, order.transactionId);
		expect(csrfGuard.status).toBe(403);
		expect(csrfGuard.state).toBe('processing');
		expect(csrfGuard.revision).toBe(0);

		// Tandai selesai lalu pastikan pindah ke tab Selesai.
		await card.getByRole('button', { name: /tandai selesai/i }).click();
		await expect(card).toHaveCount(0, { timeout: 30_000 });
		await page.getByRole('tab', { name: 'Selesai', exact: true }).click();
		const doneCard = page.locator('article', { hasText: customer });
		await expect(doneCard).toBeVisible({ timeout: 30_000 });
		await expect(
			doneCard.getByLabel(`Nomor pesanan ${order.orderLabel}`, { exact: true })
		).toBeVisible();
		await expect(doneCard.getByText(order.orderLabel, { exact: true })).toBeVisible();
		await expect(doneCard.getByText('Total Rp10.000')).toBeVisible();
		await expect(doneCard.getByText('Es Teh UAT', { exact: false })).toHaveCount(0);
		await doneCard.getByRole('button', { name: /lihat detail pesanan/i }).click();
		const detail = page.getByRole('dialog');
		await expect(detail).toBeVisible();
		await expect(detail.getByText('Es Teh UAT', { exact: false })).toBeVisible();
		await expect(
			detail.getByLabel(`Nomor pesanan ${order.orderLabel}`, { exact: true })
		).toBeVisible();
		await expect(detail.getByText(order.orderLabel, { exact: true })).toBeVisible();
		await expect(detail.getByText('Sedikit Gula', { exact: true })).toBeVisible();
		await expect(detail.getByText('Tanpa Es', { exact: true })).toBeVisible();
		await page.keyboard.press('Escape');
		await expect(detail).toHaveCount(0);
		await expect(doneCard).toBeVisible();

		// Buka kembali lalu pastikan masuk ke tab Diproses, tahan reload.
		await doneCard.getByRole('button', { name: /buka kembali/i }).click();
		await selectTab(page, 'Diproses');
		await expect(page.locator('article', { hasText: customer })).toBeVisible({
			timeout: 30_000
		});
		await page.reload();
		await selectTab(page, 'Diproses');
		await expect(page.locator('article', { hasText: customer })).toBeVisible({
			timeout: 30_000
		});
	} finally {
		if (transactionId) await cleanupTransaction(page, transactionId);
	}
});

test('checkout order starts in Diproses then moves to Selesai', async ({ page }) => {
	await loginAsOwner(page);
	const customer = `UAT Proses ${Date.now().toString().slice(-6)}`;
	let transactionId = '';
	try {
		const order = await checkoutUatOrder(page, customer);
		transactionId = order.transactionId;

		await page.getByRole('button', { name: 'Lihat Antrean', exact: true }).click();
		await expect(page).toHaveURL(/\/antrean/);
		await selectTab(page, 'Diproses');
		const processingCard = page.locator('article', { hasText: customer });
		await expect(processingCard).toBeVisible({ timeout: 30_000 });

		await processingCard.getByRole('button', { name: /tandai selesai/i }).click();
		await expect(processingCard).toHaveCount(0, { timeout: 30_000 });

		await page.getByRole('tab', { name: 'Selesai', exact: true }).click();
		await expect(page.locator('article', { hasText: customer })).toBeVisible({
			timeout: 30_000
		});
	} finally {
		if (transactionId) await cleanupTransaction(page, transactionId);
	}
});

test('queue search filters by name and number', async ({ page }) => {
	await loginAsOwner(page);
	const customer = `UAT Antrean ${Date.now().toString().slice(-6)}`;
	let transactionId = '';
	try {
		const order = await checkoutUatOrder(page, customer);
		transactionId = order.transactionId;

		await page.getByRole('button', { name: 'Lihat Antrean', exact: true }).click();
		await expect(page).toHaveURL(/\/antrean/);
		await selectTab(page, 'Diproses');
		const card = page.locator('article', { hasText: customer });
		await expect(card).toBeVisible({ timeout: 30_000 });
		await card.getByRole('button', { name: /tandai selesai/i }).click();
		await expect(card).toHaveCount(0, { timeout: 30_000 });
		await page.getByRole('tab', { name: 'Selesai', exact: true }).click();
		const doneCard = page.locator('article', { hasText: customer });
		await expect(doneCard).toBeVisible({ timeout: 30_000 });

		// Cari nama: daftar tersaring; bersihkan; kata tak cocok; hapus; cari nomor;
		// gabung nomor + nama; gabung salah; Escape.
		await page.getByRole('button', { name: 'Cari pesanan', exact: true }).click();
		const searchBox = page.getByPlaceholder('Cari nama / nomor, misal 001 haura...');
		await expect(searchBox).toBeVisible();
		await searchBox.fill(customer);
		await expect(page.getByText('1 pesanan cocok')).toBeVisible();
		await expect(doneCard).toBeVisible();
		await page.getByRole('button', { name: 'Bersihkan pencarian', exact: true }).click();
		await expect(searchBox).toHaveValue('');
		await expect(doneCard).toBeVisible();
		await searchBox.fill('zzz-tidak-ada');
		await expect(page.getByRole('search').getByText('Tidak ada yang cocok')).toBeVisible();
		await expect(page.getByText('Tidak ada pesanan dengan nama')).toBeVisible();
		await expect(doneCard).toHaveCount(0);
		await page.getByRole('button', { name: 'Hapus pencarian', exact: true }).click();
		await expect(searchBox).toHaveCount(0);
		await expect(doneCard).toBeVisible();
		await page.getByRole('button', { name: 'Cari pesanan', exact: true }).click();
		await searchBox.fill(order.orderLabel.replace(/\D/g, ''));
		await expect(doneCard).toBeVisible();
		const digits = order.orderLabel.replace(/\D/g, '') || order.orderLabel;
		await searchBox.fill(`${digits} ${customer}`);
		await expect(page.getByText('1 pesanan cocok')).toBeVisible();
		await expect(doneCard).toBeVisible();
		await searchBox.fill(`${digits} zzz-salah`);
		await expect(page.getByRole('search').getByText('Tidak ada yang cocok')).toBeVisible();
		await expect(doneCard).toHaveCount(0);
		await page.keyboard.press('Escape');
		await expect(searchBox).toHaveCount(0);
		await expect(doneCard).toBeVisible();
	} finally {
		if (transactionId) await cleanupTransaction(page, transactionId);
	}
});

test('shared IndexedDB keeps concurrent intents and refuses capacity eviction', async ({
	page,
	context
}) => {
	await page.goto('/login');
	const second = await context.newPage();
	await second.goto('/login');
	try {
		const saves = [page, second].map((tab, index) =>
			tab.evaluate(async (n) => {
				const path = '/src/lib/utils/orderQueueLocal.ts';
				const queue = await import(/* @vite-ignore */ path);
				const key = `atomic-fixture-${n}`;
				const card = {
					idempotency_key: key,
					buku_kas_id: `bk-${key}`,
					transaction_id: `transaction-${key}`,
					nominal: 10000,
					nomor_harian: n + 1,
					nama_pelanggan: `Pelanggan atomic ${n}`,
					waktu: '2026-10-02T01:00:00.000Z',
					preparation_state: 'pending',
					preparation_revision: 0,
					preparation_completed_at: null,
					items: [
						{
							nama: 'Jus atomic',
							jumlah: 1,
							gula: null,
							es: null,
							catatan: null,
							tambahan: []
						}
					],
					unsynced: false
				};
				await queue.saveStatusIntent({
					branch: 'samarinda',
					idempotency_key: key,
					target: 'done',
					expected_revision: 0,
					userId: 'fixture-user',
					card
				});
			}, index)
		);
		await Promise.all(saves);
		await page.reload();
		const projected = await page.evaluate(async () => {
			const path = '/src/lib/utils/orderQueueLocal.ts';
			const queue = await import(/* @vite-ignore */ path);
			const records = await queue.loadStatusIntents('samarinda');
			return queue
				.mergeQueueWithLocal([], [], records, 'samarinda', 'fixture-user')
				.map(
					(card: {
						idempotency_key: string;
						preparation_state: string;
						nama_pelanggan: string;
						items: Array<{ nama: string }>;
						unsynced: boolean;
					}) => ({
						key: card.idempotency_key,
						state: card.preparation_state,
						customer: card.nama_pelanggan,
						item: card.items[0]?.nama,
						unsynced: card.unsynced
					})
				)
				.sort((a: { key: string }, b: { key: string }) => (a.key < b.key ? -1 : 1));
		});
		expect(projected).toEqual([
			{
				key: 'atomic-fixture-0',
				state: 'done',
				customer: 'Pelanggan atomic 0',
				item: 'Jus atomic',
				unsynced: true
			},
			{
				key: 'atomic-fixture-1',
				state: 'done',
				customer: 'Pelanggan atomic 1',
				item: 'Jus atomic',
				unsynced: true
			}
		]);
		const capacity = await page.evaluate(async () => {
			const path = '/src/lib/utils/orderQueueLocal.ts';
			const queue = await import(/* @vite-ignore */ path);
			for (let n = 2; n < 200; n++)
				await queue.saveStatusIntent({
					branch: 'samarinda',
					idempotency_key: `atomic-fixture-${n}`,
					target: 'done',
					expected_revision: 0,
					userId: 'fixture-user'
				});
			let message = '';
			try {
				await queue.saveStatusIntent({
					branch: 'samarinda',
					idempotency_key: 'atomic-fixture-overflow',
					target: 'done',
					expected_revision: 0,
					userId: 'fixture-user'
				});
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
			}
			await queue.saveStatusIntent({
				branch: 'samarinda',
				idempotency_key: 'atomic-fixture-0',
				target: 'pending',
				expected_revision: 1,
				userId: 'fixture-user',
				card: {
					idempotency_key: 'atomic-fixture-0',
					buku_kas_id: 'bk-atomic-fixture-0',
					transaction_id: 'transaction-atomic-fixture-0',
					nominal: 10000,
					nomor_harian: 1,
					nama_pelanggan: 'Pelanggan atomic replacement',
					waktu: '2026-10-02T01:00:00.000Z',
					preparation_state: 'pending',
					preparation_revision: 1,
					preparation_completed_at: null,
					items: [
						{
							nama: 'Jus replacement',
							jumlah: 1,
							gula: null,
							es: null,
							catatan: null,
							tambahan: []
						}
					],
					unsynced: true
				}
			});
			const records = await queue.loadStatusIntents('samarinda');
			return {
				message,
				count: records.length,
				first: records.find(
					(r: { idempotency_key: string }) => r.idempotency_key === 'atomic-fixture-0'
				),
				hasOverflow: records.some(
					(r: { idempotency_key: string }) => r.idempotency_key === 'atomic-fixture-overflow'
				)
			};
		});
		expect(capacity.message).toBe(
			'Terlalu banyak perubahan status belum tersinkron. Sinkronkan dulu lalu coba lagi.'
		);
		expect(capacity.count).toBe(200);
		expect(capacity.hasOverflow).toBe(false);
		expect(capacity.first).toMatchObject({
			target: 'pending',
			expected_revision: 1,
			card: { nama_pelanggan: 'Pelanggan atomic replacement' }
		});
	} finally {
		await second.close();
	}
});

test('staged status predecessor and latest target survive reload and stale rejection', async ({
	page
}) => {
	await page.goto('/login');
	const key = `antrean-predecessor-${Date.now()}`;
	const staged = await page.evaluate(async (idempotencyKey) => {
		const path = '/src/lib/utils/orderQueueLocal.ts';
		const queue = await import(/* @vite-ignore */ path);
		const card = {
			idempotency_key: idempotencyKey,
			buku_kas_id: 'bk-predecessor',
			transaction_id: 'transaction-predecessor',
			nominal: 10000,
			nomor_harian: 7,
			nama_pelanggan: 'Pelanggan predecessor',
			waktu: '2026-10-02T01:00:00.000Z',
			preparation_state: 'pending',
			preparation_revision: 0,
			preparation_completed_at: null,
			items: [
				{ nama: 'Jus fixture', jumlah: 1, gula: null, es: null, catatan: null, tambahan: [] }
			],
			unsynced: false
		};
		const originalNow = Date.now;
		Date.now = () => Date.UTC(2026, 9, 2, 1, 0);
		try {
			await queue.saveStatusIntent({
				branch: 'samarinda',
				idempotency_key: idempotencyKey,
				target: 'done',
				expected_revision: 0,
				userId: 'uat-pemilik-samarinda',
				card
			});
			const predecessor = await queue.stageStatusIntent('samarinda', idempotencyKey);
			await queue.saveStatusIntent({
				branch: 'samarinda',
				idempotency_key: idempotencyKey,
				target: 'pending',
				expected_revision: 0,
				userId: 'uat-pemilik-samarinda',
				card
			});
			return predecessor;
		} finally {
			Date.now = originalNow;
		}
	}, key);
	expect(staged).toMatchObject({ idempotency_key: key, target: 'done', expected_revision: 0 });
	await page.reload();
	const persisted = await page.evaluate(async (idempotencyKey) => {
		const path = '/src/lib/utils/orderQueueLocal.ts';
		const queue = await import(/* @vite-ignore */ path);
		const intent = (await queue.loadStatusIntents('samarinda')).find(
			(item: { idempotency_key: string }) => item.idempotency_key === idempotencyKey
		);
		return {
			target: intent?.target,
			desiredRevision: intent?.expected_revision,
			stagedTarget: intent?.in_flight?.target,
			stagedRevision: intent?.in_flight?.expected_revision,
			cardName: intent?.card?.nama_pelanggan
		};
	}, key);
	expect(persisted).toEqual({
		target: 'pending',
		desiredRevision: 0,
		stagedTarget: 'done',
		stagedRevision: 0,
		cardName: 'Pelanggan predecessor'
	});
	const resolved = await page.evaluate(
		async ({ idempotencyKey, sent }) => {
			const path = '/src/lib/utils/orderQueueLocal.ts';
			const queue = await import(/* @vite-ignore */ path);
			await queue.acknowledgeStatusIntent('samarinda', sent, {
				idempotency_key: idempotencyKey,
				transaction_id: 'transaction-predecessor',
				preparation_state: 'done',
				preparation_revision: 1,
				preparation_completed_at: '2026-10-02T01:02:00.000Z',
				preparation_completed_by: 'uat-pemilik-samarinda',
				idempotent: true
			});
			const staleRejected = await queue.rejectStagedStatusIntent('samarinda', sent);
			const next = await queue.stageStatusIntent('samarinda', idempotencyKey);
			const latest = (await queue.loadStatusIntents('samarinda')).find(
				(item: { idempotency_key: string }) => item.idempotency_key === idempotencyKey
			);
			return {
				target: latest?.target,
				revision: latest?.expected_revision,
				staleRejected,
				stagedTarget: latest?.in_flight?.target,
				nextTarget: next?.target,
				nextRevision: next?.expected_revision
			};
		},
		{ idempotencyKey: key, sent: staged }
	);
	expect(resolved).toEqual({
		target: 'pending',
		revision: 1,
		staleRejected: false,
		stagedTarget: 'pending',
		nextTarget: 'pending',
		nextRevision: 1
	});
	const staleRemoval = await page.evaluate(async (baseKey) => {
		const path = '/src/lib/utils/orderQueueLocal.ts';
		const queue = await import(/* @vite-ignore */ path);
		const idempotencyKey = `${baseKey}-remove`;
		const originalNow = Date.now;
		Date.now = () => Date.UTC(2026, 9, 2, 1, 0);
		try {
			await queue.saveStatusIntent({
				branch: 'samarinda',
				idempotency_key: idempotencyKey,
				target: 'done',
				expected_revision: 0,
				userId: 'uat-pemilik-samarinda'
			});
			const old = (await queue.loadStatusIntents('samarinda')).find(
				(item: { idempotency_key: string }) => item.idempotency_key === idempotencyKey
			);
			await queue.saveStatusIntent({
				branch: 'samarinda',
				idempotency_key: idempotencyKey,
				target: 'pending',
				expected_revision: 0,
				userId: 'uat-pemilik-samarinda'
			});
			const removed = await queue.removeStatusIntent('samarinda', idempotencyKey, {
				target: old.target,
				updated_at: old.updated_at,
				intent_id: old.intent_id,
				expected_revision: old.expected_revision
			});
			const current = (await queue.loadStatusIntents('samarinda')).find(
				(item: { idempotency_key: string }) => item.idempotency_key === idempotencyKey
			);
			return {
				removed,
				target: current?.target,
				replaced: current?.intent_id !== old.intent_id
			};
		} finally {
			Date.now = originalNow;
		}
	}, key);
	expect(staleRemoval).toEqual({ removed: false, target: 'pending', replaced: true });
});

test('legacy status intent without a token is staged and replayed', async ({ page }) => {
	await loginAsOwner(page);
	const order = await checkoutUatOrder(page, `UAT legacy intent ${Date.now()}`);
	let staged: {
		idempotency_key: string;
		intent_id: string;
		target: string;
		expected_revision: number;
	} | null = null;
	const posts: Array<{ idempotency_key: string; target: string; expected_revision: number }> = [];
	try {
		const key = await page.evaluate(async (transactionId) => {
			const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
			const session = await import(/* @vite-ignore */ '/src/lib/auth/offlineSession.ts');
			const response = await fetch('/api/antrean?state=processing&limit=100');
			const payload = await response.json();
			const row = payload.data.items.find(
				(item: { transaction_id: string }) => item.transaction_id === transactionId
			);
			const snapshot = session.readOfflineSessionSnapshot();
			const user = snapshot?.user as { id?: string; username?: string } | undefined;
			const branch = session.getOfflineSessionBranch(snapshot);
			if (!row || !branch || branch !== 'samarinda')
				throw new Error('Legacy fixture scope is invalid');
			await local.loadStatusIntents(branch);
			const database = await new Promise<IDBDatabase>((resolve, reject) => {
				const request = indexedDB.open('zatiaras-queue-v1');
				request.onsuccess = () => resolve(request.result);
				request.onerror = () => reject(request.error);
			});
			const legacy = {
				branch,
				idempotency_key: row.idempotency_key,
				target: 'done',
				expected_revision: 0,
				userId: user?.id || user?.username || '',
				updated_at: Date.UTC(2026, 9, 2, 1, 0)
			};
			await new Promise<void>((resolve, reject) => {
				const transaction = database.transaction('order-queue', 'readwrite');
				transaction.oncomplete = () => resolve();
				transaction.onerror = () => reject(transaction.error);
				transaction.onabort = () => reject(transaction.error);
				transaction.objectStore('order-queue').put([legacy], `antrean-intents:${branch}`);
			});
			database.close();
			return row.idempotency_key as string;
		}, order.transactionId);
		await page.route('**/api/antrean/status', async (route) => {
			posts.push(route.request().postDataJSON() as (typeof posts)[number]);
			const local = await page.evaluate(async (idempotencyKey) => {
				const queue = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
				return (await queue.loadStatusIntents('samarinda')).find(
					(item: { idempotency_key: string }) => item.idempotency_key === idempotencyKey
				);
			}, key);
			staged = local?.in_flight ?? null;
			await route.continue();
		});
		const acknowledgement = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === '/api/antrean/status' &&
				response.request().method() === 'POST' &&
				response.request().postDataJSON()?.idempotency_key === key
		);
		await page.goto('/antrean');
		const acknowledged = await acknowledgement;
		expect(acknowledged.status()).toBe(200);
		await acknowledged.finished();
		await expect
			.poll(() =>
				page.evaluate(async (idempotencyKey) => {
					const response = await fetch('/api/antrean?state=done&limit=100');
					const payload = await response.json();
					const row = payload.data.items.find(
						(item: { idempotency_key: string }) => item.idempotency_key === idempotencyKey
					);
					return row ? `${row.preparation_state}:${row.preparation_revision}` : 'not-committed';
				}, key)
			)
			.toBe('done:1');
		expect(posts).toEqual([{ idempotency_key: key, target: 'done', expected_revision: 0 }]);
		expect(staged).toMatchObject({
			idempotency_key: key,
			target: 'done',
			expected_revision: 0
		});
		const stagedSnapshot = staged as { intent_id?: string } | null;
		expect(stagedSnapshot?.intent_id).toBeTruthy();
		// Target commit can be visible before the response is consumed and local IDB acknowledgement finishes.
		await expect
			.poll(() =>
				page.evaluate(async () => {
					const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
					return await local.loadStatusIntents('samarinda');
				})
			)
			.toEqual([]);
		expect(posts).toEqual([{ idempotency_key: key, target: 'done', expected_revision: 0 }]);
	} finally {
		await page.unroute('**/api/antrean/status').catch(() => {});
		await cleanupTransaction(page, order.transactionId);
	}
});

test('POS recovery trusts the verified session branch, not selectedBranch', async ({ page }) => {
	await loginAsOwner(page);
	let postCount = 0;
	await page.route('**/api/pos/transaction', async (route) => {
		postCount++;
		await route.fulfill({ status: 503, json: { message: 'Unexpected foreign branch replay' } });
	});
	const fixture = await page.evaluate(async () => {
		const offlinePath = '/src/lib/utils/offline.ts';
		const sessionPath = '/src/lib/auth/offlineSession.ts';
		const offline = await import(/* @vite-ignore */ offlinePath);
		const session = await import(/* @vite-ignore */ sessionPath);
		const previousBranch = localStorage.getItem('selectedBranch');
		await offline.addPendingTransaction(
			{
				queue_id: 'antrean-scope-fixture',
				type: 'pos_transaction',
				branch: 'balikpapan',
				status: 'failed',
				failure_kind: 'auth',
				request: { idempotency_key: 'antrean-scope-fixture-key' },
				receipt: { items: [] }
			},
			'balikpapan'
		);
		localStorage.setItem('selectedBranch', 'balikpapan');
		return {
			previousBranch,
			sessionBranch: session.getOfflineSessionBranch(session.readOfflineSessionSnapshot())
		};
	});
	try {
		expect(fixture.sessionBranch).toBe('samarinda');
		await page.evaluate(async () => {
			const changed = new Promise<void>((resolve) =>
				window.addEventListener('pending-changed', () => resolve(), { once: true })
			);
			window.dispatchEvent(new Event('auth-session-refreshed'));
			await changed;
		});
		await page.evaluate(async () => {
			const path = '/src/lib/services/offlineSync.ts';
			const sync = await import(/* @vite-ignore */ path);
			await sync.syncPendingTransactions({ force: true });
		});
		const pending = await page.evaluate(async () => {
			const path = '/src/lib/utils/offline.ts';
			const offline = await import(/* @vite-ignore */ path);
			const queue = await offline.getPendingTransactions();
			return queue.find((item: { queue_id: string }) => item.queue_id === 'antrean-scope-fixture');
		});
		expect(postCount).toBe(0);
		expect(pending).toMatchObject({
			branch: 'balikpapan',
			status: 'failed',
			failure_kind: 'auth'
		});
	} finally {
		await page.evaluate(async (previousBranch) => {
			const path = '/src/lib/utils/offline.ts';
			const offline = await import(/* @vite-ignore */ path);
			await offline.removePendingTransaction('antrean-scope-fixture');
			if (previousBranch === null) localStorage.removeItem('selectedBranch');
			else localStorage.setItem('selectedBranch', previousBranch);
		}, fixture.previousBranch);
		await page.unroute('**/api/pos/transaction');
	}
});
test('POS replay stops after the verified session branch changes mid-flight', async ({ page }) => {
	await loginAsOwner(page);
	let postCount = 0;
	let releaseFirstRequest!: () => void;
	let resolveFirstRequest!: () => void;
	const firstRequest = new Promise<void>((resolve) => {
		resolveFirstRequest = resolve;
	});
	const releaseResponse = new Promise<void>((resolve) => {
		releaseFirstRequest = resolve;
	});
	await page.route('**/api/pos/transaction', async (route) => {
		postCount++;
		if (postCount === 1) {
			resolveFirstRequest();
			await releaseResponse;
		}
		await route.fulfill({ status: 503, json: { message: 'Fixture replay outage' } });
	});
	const previousSession = await page.evaluate(() => localStorage.getItem('zatiaras_session'));
	const fixtureIds = ['antrean-scope-flight-1', 'antrean-scope-flight-2'];
	let replay: Promise<void> | undefined;
	try {
		await page.evaluate(async (queueIds) => {
			const path = '/src/lib/utils/offline.ts';
			const offline = await import(/* @vite-ignore */ path);
			for (const queueId of queueIds) {
				await offline.addPendingTransaction(
					{
						queue_id: queueId,
						type: 'pos_transaction',
						branch: 'samarinda',
						status: 'pending',
						request: { idempotency_key: `${queueId}-key` }
					},
					'samarinda'
				);
			}
		}, fixtureIds);
		replay = page.evaluate(async () => {
			const path = '/src/lib/services/offlineSync.ts';
			const sync = await import(/* @vite-ignore */ path);
			await sync.syncPendingTransactions({ force: true });
		});
		await firstRequest;
		await page.evaluate(async () => {
			const path = '/src/lib/auth/offlineSession.ts';
			const session = await import(/* @vite-ignore */ path);
			const snapshot = session.readOfflineSessionSnapshot();
			if (!snapshot) throw new Error('Offline session snapshot missing');
			session.persistOfflineSessionSnapshot(
				{ ...snapshot.user, branch: 'balikpapan' },
				snapshot.expiresAt
			);
		});
		releaseFirstRequest();
		await replay;
		const queue = await page.evaluate(async (queueIds) => {
			const path = '/src/lib/utils/offline.ts';
			const offline = await import(/* @vite-ignore */ path);
			return (await offline.getPendingTransactions()).filter((item: { queue_id: string }) =>
				queueIds.includes(item.queue_id)
			);
		}, fixtureIds);
		expect(postCount).toBe(1);
		expect(queue).toMatchObject([
			{ queue_id: fixtureIds[0], status: 'failed', failure_kind: 'server' },
			{ queue_id: fixtureIds[1], status: 'pending', attempt_count: 0 }
		]);
	} finally {
		releaseFirstRequest();
		await page.evaluate(
			async ({ queueIds, sessionValue }) => {
				const path = '/src/lib/utils/offline.ts';
				const offline = await import(/* @vite-ignore */ path);
				for (const queueId of queueIds) await offline.removePendingTransaction(queueId);
				if (sessionValue === null) localStorage.removeItem('zatiaras_session');
				else localStorage.setItem('zatiaras_session', sessionValue);
			},
			{ queueIds: fixtureIds, sessionValue: previousSession }
		);
		await page.unroute('**/api/pos/transaction');
	}
});
