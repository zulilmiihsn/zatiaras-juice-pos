import { expect, test } from '@playwright/test';
import { gotoHydrated } from '../helpers';
import {
	waitForNotificationSettings,
	selectTab,
	device,
	local,
	chimeStarts,
	wake,
	checkout,
	cleanup
} from './support';

export function registerDelivery() {
	test('web order rings once outside Antrean and opens its waiting queue', async ({
		browser,
		baseURL
	}) => {
		const { context, page } = await device(browser, baseURL);
		try {
			let orderId: string | null = null;
			let reads = 0;
			let signal: (() => void) | undefined;
			await page.routeWebSocket('**/api/realtime?*', (socket) => {
				signal = () => socket.send(JSON.stringify({ table: 'web_orders', action: 'sync' }));
			});
			await page.route('**/api/antrean/web', async (route) => {
				const orders = orderId
					? [
							{
								id: orderId,
								name: 'Pesanan daring',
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
				reads++;
			});
			await page.goto('/pos');
			// A fulfilled request can belong to the previous document. Wait for this queue's baseline.
			await expect
				.poll(() =>
					page.evaluate(async () => {
						const path = '/src/lib/stores/webOrders.svelte.ts';
						const queue = (await import(/* @vite-ignore */ path)).webOrders.current;
						return queue?.enabled && !queue.unavailable && queue.orders.length === 0;
					})
				)
				.toBe(true);
			await expect.poll(() => Boolean(signal)).toBe(true);
			await page.keyboard.press('Tab');
			await expect
				.poll(() =>
					page.evaluate(async () => {
						const path = '/src/lib/stores/orderNotificationState.svelte.ts';
						return (await import(/* @vite-ignore */ path)).orderNotifications.audioReady;
					})
				)
				.toBe(true);
			const before = await chimeStarts(page);
			// A session refresh replaces the profile object even when the cashier is unchanged.
			const preserved = await page.evaluate(async () => {
				const usersPath = '/src/lib/stores/userRole.svelte.ts';
				const queuePath = '/src/lib/stores/webOrders.svelte.ts';
				const { userProfile, userRole, setUserRole } = await import(/* @vite-ignore */ usersPath);
				const { webOrders } = await import(/* @vite-ignore */ queuePath);
				const baseline = webOrders.current;
				setUserRole(userRole.value, { ...userProfile.value });
				await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
				return baseline !== null && baseline === webOrders.current;
			});
			expect(preserved, 'same cashier keeps the loaded web queue').toBe(true);
			orderId = 'ZT-ABC234';
			signal!();
			await expect(page.getByText('1 pesanan web menunggu kasir')).toBeVisible({ timeout: 4000 });
			await expect.poll(() => chimeStarts(page)).toBe(before + 9);
			const readCount = reads;
			signal!();
			await expect.poll(() => reads).toBeGreaterThan(readCount);
			await page.getByRole('link', { name: 'Buka Antrean', exact: true }).click();
			await expect(page.getByTestId('web-order-card')).toContainText('ZT-ABC234');
			expect(await chimeStarts(page)).toBe(before + 9);
			await page.evaluate(async () => {
				const path = '/src/lib/stores/orderNotificationState.svelte.ts';
				await (await import(/* @vite-ignore */ path)).orderNotifications.setSound(false);
			});
			orderId = 'ZT-ABC235';
			signal!();
			await expect(page.getByTestId('web-order-card')).toContainText('ZT-ABC235');
			expect(await chimeStarts(page)).toBe(before + 9);
		} finally {
			await context.close();
		}
	});

	test('Antrean settings matches the settings shell, adapts to mobile, and keeps device details optional', async ({
		browser,
		baseURL
	}, testInfo) => {
		const { context, page } = await device(browser, baseURL);
		try {
			await gotoHydrated(page, '/pengaturan', 'h2:text-is("Pemilik Kios")');
			const referenceHeader = await page.locator('.page-header').evaluate((element) => {
				const style = getComputedStyle(element);
				return {
					background: style.backgroundImage,
					radius: style.borderBottomLeftRadius
				};
			});
			await page.getByRole('link', { name: /^Antrean Notifikasi$/ }).click();
			await expect(
				page.getByRole('heading', { name: 'Pengaturan Antrean', level: 1 })
			).toBeVisible();
			const header = page.locator('.page-header');
			expect(
				await header.evaluate((element) => {
					const style = getComputedStyle(element);
					return {
						background: style.backgroundImage,
						radius: style.borderBottomLeftRadius
					};
				})
			).toEqual(referenceHeader);

			const sound = page.getByRole('region', { name: 'Suara perangkat ini' });
			const push = page.getByRole('region', { name: 'Notifikasi saat aplikasi tertutup' });
			for (const width of [320, 390, 1280]) {
				await page.setViewportSize({ width, height: 900 });
				const headerBox = (await header.boundingBox())!;
				expect(headerBox.x).toBe(0);
				expect(headerBox.width).toBe(width);
				expect(
					await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
				).toBe(true);
				const soundBox = (await sound.boundingBox())!;
				const pushBox = (await push.boundingBox())!;
				if (width < 768) {
					expect(pushBox.x).toBe(soundBox.x);
					expect(pushBox.y).toBeGreaterThanOrEqual(soundBox.y + soundBox.height);
				} else {
					expect(pushBox.x).toBeGreaterThan(soundBox.x + soundBox.width);
					expect(pushBox.y).toBe(soundBox.y);
				}
				await page.screenshot({
					path: testInfo.outputPath(`antrean-settings-${width}.png`),
					fullPage: true
				});
			}

			await expect(page.getByText('Service worker', { exact: true })).toBeHidden();
			await page.getByText('Detail perangkat', { exact: true }).click();
			await expect(page.getByText('Service worker', { exact: true })).toBeVisible();
			await page.getByRole('link', { name: 'Kembali ke Pengaturan', exact: true }).click();
			await expect(page).toHaveURL(/\/pengaturan$/);
			await expect(page.getByText('Pemilik Kios', { exact: true })).toBeVisible();
			const ownerAccess = page.getByRole('link', { name: 'Kelola usaha', exact: true });
			await expect(ownerAccess).toBeVisible();
			await expect(ownerAccess).toHaveAttribute('href', '/pengaturan/pemilik');
			const theme = await page.evaluate(() => {
				const reference = document.createElement('span');
				document.body.append(reference);
				try {
					reference.className = 'btn-brand-primary';
					const buttonBackground = getComputedStyle(reference).backgroundImage;
					const colors: Record<string, string> = {};
					for (const color of ['pink', 'emerald', 'amber']) {
						reference.style.color = `var(--color-${color}-600)`;
						colors[color] = getComputedStyle(reference).color;
					}
					return { buttonBackground, colors };
				} finally {
					reference.remove();
				}
			});
			await expect(ownerAccess).toHaveCSS('background-image', theme.buttonBackground);
			const menus = page.getByRole('navigation', { name: 'Menu pengaturan', exact: true });
			await expect(menus.getByRole('link')).toHaveCount(3);
			await expect(menus.getByRole('button')).toHaveCount(1);
			for (const [role, name, color] of [
				['link', /^Antrean /, 'pink'],
				['link', /^Pengaturan Printer /, 'emerald'],
				['link', /^Riwayat /, 'amber'],
				['button', /^Install PWA /, 'pink']
			] as const) {
				const icon = menus.getByRole(role, { name }).locator(':scope > span').first();
				await expect(icon).toHaveCSS('color', theme.colors[color]);
			}
			const antreanCard = menus.getByRole('link', { name: /^Antrean / });
			const printerCard = menus.getByRole('link', { name: /^Pengaturan Printer / });
			for (const width of [320, 390, 1280]) {
				await page.setViewportSize({ width, height: 900 });
				const [antreanBox, printerBox] = await Promise.all([
					antreanCard.boundingBox(),
					printerCard.boundingBox()
				]);
				expect(antreanBox).not.toBeNull();
				expect(printerBox).not.toBeNull();
				if (width < 768) {
					expect(printerBox!.x).toBe(antreanBox!.x);
					expect(printerBox!.width).toBe(antreanBox!.width);
					expect(printerBox!.y).toBeGreaterThanOrEqual(antreanBox!.y + antreanBox!.height);
				} else {
					expect(printerBox!.x).toBeGreaterThan(antreanBox!.x + antreanBox!.width);
					expect(Math.abs(printerBox!.y - antreanBox!.y)).toBeLessThanOrEqual(1);
				}
				await expect(ownerAccess).toBeVisible();
				expect(
					await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
				).toBe(true);
				await page.screenshot({
					path: testInfo.outputPath(`pengaturan-${width}.png`),
					fullPage: true
				});
			}
		} finally {
			await context.close();
		}
	});

	test('Antrean checkout alerts same branch recipients, not origin, and visible queue only silences its own profile', async ({
		browser,
		baseURL
	}) => {
		const clients: Awaited<ReturnType<typeof device>>[] = [];
		try {
			for (let index = 0; index < 3; index++) clients.push(await device(browser, baseURL));
		} catch (error) {
			await Promise.allSettled(clients.map((client) => client.context.close()));
			throw error;
		}
		const [a, b, c] = clients;
		const ids: string[] = [];
		const orders: string[] = [];
		let primaryFailure: unknown;
		let hasFailure = false;
		try {
			await b.page.getByRole('button', { name: 'Tes suara', exact: true }).click();
			await c.page.getByRole('button', { name: 'Tes suara', exact: true }).click();
			const bNotes = await chimeStarts(b.page),
				cNotes = await chimeStarts(c.page);
			const first = await checkout(a.page, 'Notifikasi pertama');
			ids.push(first.transactionId);
			orders.push(first.orderId);
			const input = first.requestBody;
			if (!input) throw new Error('Request checkout online tidak ditemukan');
			// Two genuine concurrent D1 checkouts exercise a coalesced realtime wake-up; no checkout endpoint mock.
			const rapid = await a.page.evaluate(async (body) => {
				const csrf = (await (await fetch('/api/csrf')).json()).token;
				return Promise.all(
					[1, 2].map(async (index) => {
						const response = await fetch('/api/pos/transaction', {
							method: 'POST',
							headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
							body: JSON.stringify({
								...body,
								idempotency_key: crypto.randomUUID(),
								nama_pelanggan: `Notifikasi cepat ${index}`
							})
						});
						if (!response.ok) throw new Error(`Checkout nyata gagal: ${response.status}`);
						return (await response.json()).data as { transaction_id: string; buku_kas_id: string };
					})
				);
			}, input);
			for (const order of rapid) {
				ids.push(order.transaction_id);
				orders.push(order.buku_kas_id);
			}
			await wake(b.page);
			await wake(c.page);
			await wake(a.page);
			await expect
				.poll(async () =>
					(await local(b.page))?.events.map((event: { order_id: string }) => event.order_id).sort()
				)
				.toEqual([...orders].sort());
			await expect
				.poll(async () =>
					(await local(c.page))?.events.map((event: { order_id: string }) => event.order_id).sort()
				)
				.toEqual([...orders].sort());
			expect((await local(a.page))?.events).toEqual([]);
			await expect(
				b.page.getByRole('complementary', { name: 'Notifikasi pesanan baru' })
			).toBeVisible();
			await expect
				.poll(() => chimeStarts(b.page), { timeout: 15_000 })
				.toBeGreaterThanOrEqual(bNotes + 3);
			await expect
				.poll(() => chimeStarts(c.page), { timeout: 15_000 })
				.toBeGreaterThanOrEqual(cNotes + 3);
			const tab = await b.context.newPage();
			await tab.goto('/antrean', { waitUntil: 'domcontentloaded' });
			await expect.poll(async () => (await local(b.page))?.events).toEqual([]);
			await expect
				.poll(async () =>
					(await local(c.page))?.events.map((event: { order_id: string }) => event.order_id).sort()
				)
				.toEqual([...orders].sort());
			await expect(
				b.page.getByRole('complementary', { name: 'Notifikasi pesanan baru' })
			).toHaveCount(0);
			const bSeenNotes = await chimeStarts(b.page),
				cUnseenNotes = await chimeStarts(c.page);
			await expect
				.poll(() => chimeStarts(c.page), { timeout: 15_000 })
				.toBeGreaterThanOrEqual(cUnseenNotes + 3);
			expect(await chimeStarts(b.page)).toBe(bSeenNotes);
			const card = tab.locator('article', { hasText: 'Notifikasi pertama' });
			await selectTab(tab, 'Diproses');
			await expect(card).toBeVisible();
			const statusSaved = () =>
				tab.waitForResponse(
					(response) =>
						new URL(response.url()).pathname === '/api/antrean/status' &&
						response.request().method() === 'POST'
				);
			const completed = statusSaved();
			await card.getByRole('button', { name: /tandai selesai/i }).click();
			const completedResponse = await completed;
			expect(completedResponse.ok(), await completedResponse.text()).toBe(true);
			await tab.getByRole('tab', { name: 'Selesai', exact: true }).click();
			const reopened = statusSaved();
			await tab
				.locator('article', { hasText: 'Notifikasi pertama' })
				.getByRole('button', { name: /buka kembali/i })
				.click();
			// Status updates and void touch the same ledger row; do not race teardown with a pending transition.
			const reopenedResponse = await reopened;
			expect(reopenedResponse.ok(), await reopenedResponse.text()).toBe(true);
			await wake(c.page);
			expect(
				(await local(c.page))?.events.map((event: { order_id: string }) => event.order_id).sort()
			).toEqual([...orders].sort());
			expect(
				new Set((await local(c.page))?.events.map((event: { event_id: string }) => event.event_id))
					.size
			).toBe(3);
		} catch (error) {
			hasFailure = true;
			primaryFailure = error;
		} finally {
			const cleaned = await Promise.allSettled([cleanup(a.page, ids)]);
			const closed = await Promise.allSettled(clients.map((client) => client.context.close()));
			// Failed teardown must fail a passing test, but cannot mask the original behavioral assertion.
			if (!hasFailure) {
				const teardownFailure = [...cleaned, ...closed].find(
					(result) => result.status === 'rejected'
				);
				if (teardownFailure?.status === 'rejected') {
					hasFailure = true;
					primaryFailure = teardownFailure.reason;
				}
			}
		}
		if (hasFailure) throw primaryFailure;
	});

	test('Antrean sound preference persists across tabs and devices remain independent at mobile widths', async ({
		browser,
		baseURL
	}) => {
		const a = await device(browser, baseURL),
			b = await device(browser, baseURL);
		try {
			await a.page.setViewportSize({ width: 320, height: 740 });
			const sound = a.page.getByRole('switch', { name: 'Suara pesanan baru' });
			await sound.uncheck();
			await a.page.reload({ waitUntil: 'domcontentloaded' });
			await waitForNotificationSettings(a.page);
			await expect(sound).not.toBeChecked();
			const tab = await a.context.newPage();
			await tab.goto('/pengaturan/antrean', { waitUntil: 'domcontentloaded' });
			await waitForNotificationSettings(tab);
			await expect(tab.getByRole('switch', { name: 'Suara pesanan baru' })).not.toBeChecked();
			await expect(b.page.getByRole('switch', { name: 'Suara pesanan baru' })).toBeChecked();
			await a.page.setViewportSize({ width: 390, height: 844 });
			expect(
				await a.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
			).toBe(true);
			await a.page.getByRole('button', { name: 'Tes suara', exact: true }).click();
			await expect(a.page.getByText('Audio siap di tab ini.', { exact: true })).toBeVisible();
			const peaks = await a.page.evaluate(
				() => (window as typeof window & { antreanGainPeaks: number[] }).antreanGainPeaks
			);
			expect(peaks.slice(-3)).toEqual([0.5, 0.5, 0.5]);
		} finally {
			await a.context.close();
			await b.context.close();
		}
	});
}
