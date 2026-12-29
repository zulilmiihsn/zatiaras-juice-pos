import { expect, test } from '@playwright/test';
import { loginAsOwner } from '../helpers';
import { checkoutUatOrder, cleanupTransaction, selectTab } from '../antreanHelpers';

export function registerQueueActions() {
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
				const cardsPath = '/src/lib/utils/orderQueueCards.ts';
				const queue = await import(/* @vite-ignore */ path);
				const cards = await import(/* @vite-ignore */ cardsPath);
				const records = await queue.loadStatusIntents('samarinda');
				return cards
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
}
