import { expect, test } from '@playwright/test';
import { loginAsOwner } from '../helpers';
import {
	checkoutUatOrder,
	cleanupTransaction,
	routeQueueFixtures,
	selectTab,
	type UatOrder
} from '../antreanHelpers';

export function registerSnapshotAndBadge() {
	test('search keeps pagination reachable when only the next page matches', async ({ page }) => {
		await loginAsOwner(page);
		await routeQueueFixtures(page);
		await page.goto('/antrean');
		await expect(page.locator('article')).toHaveCount(50);
		await page.getByRole('button', { name: 'Cari pesanan', exact: true }).click();
		const search = page.getByPlaceholder('Cari nama / nomor, misal 001 haura...');
		await search.fill('Pelanggan fixture 51');
		await expect(page.locator('article')).toHaveCount(0);
		await expect(page.getByText('Tidak ada yang cocok', { exact: true })).toBeVisible();
		await page.getByRole('button', { name: 'Muat lebih banyak', exact: true }).click();
		await expect(search).toHaveValue('Pelanggan fixture 51');
		await expect(page.locator('article', { hasText: 'Pelanggan fixture 51' })).toBeVisible();
		await page.keyboard.press('Escape');
		await expect(search).toHaveCount(0);
		await expect(page.locator('article')).toHaveCount(51);
	});

	test('empty status recovery preserves appended queue pages and offline snapshot', async ({
		page
	}) => {
		await loginAsOwner(page);
		await routeQueueFixtures(page);
		await page.goto('/antrean');
		await expect(page.locator('article')).toHaveCount(50);
		const result = await page.evaluate(async () => {
			const { createOrderQueueState } = await import(
				/* @vite-ignore */ '/src/lib/stores/orderQueueState.svelte.ts'
			);
			const { loadQueueSnapshot } = await import(
				/* @vite-ignore */ '/src/lib/utils/orderQueueSnapshot.ts'
			);
			const { readOfflineSessionSnapshot } = await import(
				/* @vite-ignore */ '/src/lib/auth/offlineSession.ts'
			);
			const queue = createOrderQueueState();
			const session = localStorage.getItem('zatiaras_session');
			if (!session) throw new Error('Verified session snapshot is missing');
			localStorage.removeItem('zatiaras_session');
			try {
				await queue.load();
			} finally {
				localStorage.setItem('zatiaras_session', session);
			}
			const cold = queue.items.map((card) => card.idempotency_key);
			await queue.retryStatusSync();
			const recovered = queue.items.map((card) => card.idempotency_key);
			await queue.loadMore();
			const before = queue.items.map((card) => card.idempotency_key);
			await queue.retryStatusSync();
			const userId = readOfflineSessionSnapshot()?.user?.id;
			const cached =
				typeof userId === 'string' ? await loadQueueSnapshot('samarinda', userId) : null;
			return {
				cold,
				recovered,
				before,
				after: queue.items.map((card) => card.idempotency_key),
				cached: cached?.items.map((card) => card.idempotency_key)
			};
		});
		expect(result.cold).toEqual([]);
		expect(result.recovered).toHaveLength(50);
		expect(result.recovered).toEqual(result.before.slice(0, 50));
		expect(result.before).toHaveLength(51);
		expect(result.after).toEqual(result.before);
		expect(result.cached).toEqual(result.before);
	});

	test('appended queue snapshot survives offline reload and updates the device badge', async ({
		page,
		context
	}) => {
		await loginAsOwner(page);
		await routeQueueFixtures(page);
		await page.goto('/antrean');
		await expect(page.locator('article')).toHaveCount(50);
		await page.getByRole('button', { name: 'Muat lebih banyak', exact: true }).click();
		await expect(page.locator('article')).toHaveCount(51);

		const productionPwa = process.env.E2E_PWA_MODE === '1';
		if (productionPwa) {
			await expect
				.poll(() =>
					page.evaluate(async () =>
						Boolean((await navigator.serviceWorker.getRegistration())?.active)
					)
				)
				.toBe(true);
			await page.reload();
			await expect
				.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)))
				.toBe(true);
			await expect(page.locator('article')).toHaveCount(50);
			await page.getByRole('button', { name: 'Muat lebih banyak', exact: true }).click();
			await expect(page.locator('article')).toHaveCount(51);
		}

		try {
			await context.setOffline(true);
			if (productionPwa) {
				await page.reload();
			} else {
				await page.getByRole('tab', { name: /^Masuk/ }).click();
			}
			await expect(page.locator('article')).toHaveCount(51);
			await expect(
				page.getByText('51 pesanan belum selesai tersimpan di perangkat ini')
			).toBeVisible();
			await expect(
				page.getByRole('status', { name: '51 pesanan belum selesai dari data perangkat' })
			).toBeVisible();
			await page
				.locator('article', { hasText: 'Pelanggan fixture 1' })
				.first()
				.getByRole('button', { name: /tandai selesai/i })
				.click();
			await expect(
				page.getByText('50 pesanan belum selesai tersimpan di perangkat ini')
			).toBeVisible();
			await expect(
				page.getByRole('status', { name: '50 pesanan belum selesai dari data perangkat' })
			).toBeVisible();
		} finally {
			await context.setOffline(false);
		}
	});

	test('queue badge switches to its cached source when the browser goes offline', async ({
		page,
		context
	}) => {
		await loginAsOwner(page);
		await routeQueueFixtures(page, 2);
		await page.goto('/antrean');
		await expect(page.locator('article')).toHaveCount(2);
		const initialBadge = await page.evaluate(async () => {
			const state = await import(/* @vite-ignore */ '/src/lib/stores/orderQueueState.svelte.ts');
			await state.orderQueueBadge.refresh();
			return { count: state.orderQueueBadge.count, source: state.orderQueueBadge.countSource };
		});
		expect(initialBadge).toEqual({ count: 2, source: 'server' });
		await expect(page.getByText('2 pesanan belum selesai', { exact: true })).toBeVisible();
		await expect(page.getByRole('status', { name: '2 pesanan belum selesai' })).toBeVisible();
		try {
			await context.setOffline(true);
			await expect(
				page.getByText('2 pesanan belum selesai tersimpan di perangkat ini', { exact: true })
			).toBeVisible();
			await expect(
				page.getByRole('status', { name: '2 pesanan belum selesai dari data perangkat' })
			).toBeVisible();
		} finally {
			await context.setOffline(false);
		}
	});

	test('zero cached pending orders never claim the server queue is complete', async ({
		page,
		context
	}) => {
		await loginAsOwner(page);
		await routeQueueFixtures(page, 2);
		await page.goto('/antrean');
		await expect(page.locator('article')).toHaveCount(2);
		await expect(page.getByText('2 pesanan belum selesai', { exact: true })).toBeVisible();

		try {
			await context.setOffline(true);
			await expect(
				page.getByText('2 pesanan belum selesai tersimpan di perangkat ini', { exact: true })
			).toBeVisible();
			for (const customer of ['Pelanggan fixture 1', 'Pelanggan fixture 2']) {
				await page
					.locator('article', { hasText: customer })
					.getByRole('button', { name: /tandai selesai/i })
					.click();
			}
			await expect(
				page.getByText('0 pesanan belum selesai tersimpan di perangkat ini', { exact: true })
			).toBeVisible();
			await expect(page.getByText('Semua pesanan beres', { exact: true })).toHaveCount(0);
			await expect(
				page.getByRole('status', { name: '0 pesanan belum selesai dari data perangkat' })
			).toBeVisible();
		} finally {
			await context.setOffline(false);
		}
	});

	test('a stale badge count is reconciled with the latest cache and deduplicated local order', async ({
		page
	}) => {
		await loginAsOwner(page);
		let first: UatOrder | undefined;
		let second: UatOrder | undefined;
		let releaseStale: (() => Promise<void>) | undefined;
		let overlayAdded = false;
		let staleResponseCount: number | undefined;
		let markStaleReady!: () => void;
		const staleReady = new Promise<void>((resolve) => {
			markStaleReady = resolve;
		});
		const overlayId = `badge-overlay-${Date.now()}`;
		try {
			first = await checkoutUatOrder(page, `UAT badge first ${Date.now()}`);
			second = await checkoutUatOrder(page, `UAT badge second ${Date.now()}`);
			await page.goto('/antrean');
			await selectTab(page, 'Diproses');
			await expect(page.locator('article', { hasText: first.customer })).toBeVisible();
			await expect(page.locator('article', { hasText: second.customer })).toBeVisible();
			const orders = await page.evaluate(async () => {
				const response = await fetch('/api/antrean?state=processing&limit=100');
				const payload = await response.json();
				return payload.data.items.map(
					(item: {
						idempotency_key: string;
						nama_pelanggan: string;
						preparation_revision: number;
					}) => ({
						key: item.idempotency_key,
						customer: item.nama_pelanggan,
						revision: item.preparation_revision
					})
				);
			});
			const firstOrder = orders.find(
				(order: { customer: string }) => order.customer === first?.customer
			);
			const secondOrder = orders.find(
				(order: { customer: string }) => order.customer === second?.customer
			);
			expect(firstOrder).toBeTruthy();
			expect(secondOrder).toBeTruthy();
			const firstKey = firstOrder!.key as string;
			const secondKey = secondOrder!.key as string;
			expect(secondKey).toBeTruthy();
			const settled = await page.evaluate(async () => {
				const state = await import(/* @vite-ignore */ '/src/lib/stores/orderQueueState.svelte.ts');
				await state.orderQueueBadge.refresh();
				return { count: state.orderQueueBadge.count, source: state.orderQueueBadge.countSource };
			});
			expect(settled).toEqual({ count: 2, source: 'server' });

			await page.route('**/api/antrean?*', async (route) => {
				const url = new URL(route.request().url());
				if (staleResponseCount !== undefined || url.searchParams.get('limit') !== '1') {
					await route.continue();
					return;
				}
				const response = await route.fetch();
				const body = await response.body();
				const payload = JSON.parse(body.toString('utf8'));
				staleResponseCount = payload.data.pending_count;
				markStaleReady();
				await new Promise<void>((resolve) => {
					releaseStale = async () => {
						releaseStale = undefined;
						await route.fulfill({ response, body });
						resolve();
					};
				});
			});
			await page.evaluate(async () => {
				const state = await import(/* @vite-ignore */ '/src/lib/stores/orderQueueState.svelte.ts');
				void state.orderQueueBadge.refresh();
			});
			await staleReady;
			expect(staleResponseCount).toBe(2);
			const committed = await page.evaluate(
				async ({ key, revision }) => {
					const csrfResponse = await fetch('/api/csrf');
					const csrf = await csrfResponse.json();
					if (!csrfResponse.ok || !csrf.token) return csrfResponse.status;
					const response = await fetch('/api/antrean/status', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf.token },
						body: JSON.stringify({
							idempotency_key: key,
							target: 'done',
							expected_revision: revision
						})
					});
					return response.status;
				},
				{ key: firstKey, revision: firstOrder!.revision }
			);
			expect(committed).toBe(200);

			await page.evaluate(
				async ({ id, key, customer }) => {
					const offline = await import(/* @vite-ignore */ '/src/lib/utils/offline.ts');
					await offline.addPendingTransaction(
						{
							queue_id: id,
							type: 'pos_transaction',
							branch: 'samarinda',
							status: 'failed',
							failure_kind: 'auth',
							request: { idempotency_key: key, nama_pelanggan: customer },
							receipt: {
								total_amount: 10000,
								items: [{ nama: 'Es Teh UAT', jumlah: 1, harga: 10000, nominal: 10000 }]
							},
							summary: { created_at: '2026-10-02T01:00:00.000Z' }
						},
						'samarinda'
					);
				},
				{ id: overlayId, key: secondKey!, customer: second.customer }
			);
			overlayAdded = true;
			await expect(page.locator('article', { hasText: first.customer })).toHaveCount(1);
			await page.getByRole('button', { name: 'Muat ulang Antrean', exact: true }).click();
			await expect(page.locator('article')).toHaveCount(1);
			await expect(page.locator('article', { hasText: second.customer })).toBeVisible();

			await releaseStale?.();
			const reconciled = await page.evaluate(async () => {
				const state = await import(/* @vite-ignore */ '/src/lib/stores/orderQueueState.svelte.ts');
				await state.orderQueueBadge.refresh();
				return { count: state.orderQueueBadge.count, source: state.orderQueueBadge.countSource };
			});
			expect(reconciled).toEqual({ count: 1, source: 'cached' });
			await expect(
				page.getByRole('status', { name: '1 pesanan belum selesai dari data perangkat' })
			).toBeVisible();

			await page.evaluate(async (id) => {
				const offline = await import(/* @vite-ignore */ '/src/lib/utils/offline.ts');
				await offline.removePendingTransaction(id);
				const state = await import(/* @vite-ignore */ '/src/lib/stores/orderQueueState.svelte.ts');
				await state.orderQueueBadge.refresh();
			}, overlayId);
			overlayAdded = false;
			const serverCount = await page.evaluate(async () => {
				const state = await import(/* @vite-ignore */ '/src/lib/stores/orderQueueState.svelte.ts');
				const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
				const offline = await import(/* @vite-ignore */ '/src/lib/utils/offline.ts');
				const response = await fetch('/api/antrean?state=pending&limit=1');
				const payload = await response.json();
				const intents = await local.loadStatusIntents('samarinda');
				const pending = await offline.getPendingTransactions();
				return {
					count: state.orderQueueBadge.count,
					source: state.orderQueueBadge.countSource,
					online: navigator.onLine,
					serverCount: payload.data.pending_count,
					intents: intents.map((intent: { idempotency_key: string; target: string }) => ({
						key: intent.idempotency_key,
						target: intent.target
					})),
					pending: pending.map((item: { queue_id: string; failure_kind?: string | null }) => ({
						queue_id: item.queue_id,
						failure_kind: item.failure_kind
					}))
				};
			});
			expect(serverCount.online).toBe(true);
			expect(serverCount.count).toBe(1);
			expect(serverCount.serverCount).toBe(1);
			expect(serverCount.intents).toEqual([]);
			expect(serverCount.pending).toEqual([]);
			expect(serverCount.source).toBe('server');
		} finally {
			await releaseStale?.();
			await page.unroute('**/api/antrean?*').catch(() => {});
			if (overlayAdded) {
				await page.evaluate(async (id) => {
					const offline = await import(/* @vite-ignore */ '/src/lib/utils/offline.ts');
					await offline.removePendingTransaction(id);
				}, overlayId);
			}
			if (first) await cleanupTransaction(page, first.transactionId);
			if (second) await cleanupTransaction(page, second.transactionId);
		}
	});

	test('401 status replay keeps the session error instead of a transient retry message', async ({
		page
	}) => {
		await loginAsOwner(page);
		const order = await checkoutUatOrder(page, `UAT status auth failure ${Date.now()}`);
		const posts: Array<{ idempotency_key: string; target: string; expected_revision: number }> = [];
		try {
			await page.route('**/api/antrean/status', async (route) => {
				posts.push(route.request().postDataJSON() as (typeof posts)[number]);
				await route.fulfill({ status: 401, json: { message: 'Login diperlukan' } });
			});
			await page.goto('/antrean');
			await selectTab(page, 'Diproses');
			const pendingCard = page.locator('article', { hasText: order.customer });
			await expect(pendingCard).toBeVisible();
			await pendingCard.getByRole('button', { name: /tandai selesai/i }).click();
			await expect(page.getByRole('tab', { name: /^Selesai/ })).toBeVisible();
			await page.getByRole('tab', { name: /^Selesai/ }).click();
			const completedCard = page.locator('article', { hasText: order.customer });
			await expect(completedCard).toBeVisible();
			await expect(completedCard.getByText('Belum tersinkron', { exact: true })).toBeVisible();
			await expect(
				page.getByText('Masuk kembali saat online untuk menyinkronkan status pesanan.', {
					exact: true
				})
			).toBeVisible();
			expect(posts).toContainEqual({
				idempotency_key: expect.any(String),
				target: 'done',
				expected_revision: 0
			});
			const retained = await page.evaluate(async () => {
				const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
				return await local.loadStatusIntents('samarinda');
			});
			expect(retained).toHaveLength(1);
		} finally {
			await page.unroute('**/api/antrean/status').catch(() => {});
			await cleanupTransaction(page, order.transactionId);
		}
	});
}
