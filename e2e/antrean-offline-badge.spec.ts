import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { loginAsOwner } from './helpers';
import {
	checkoutUatOrder,
	cleanupTransaction,
	routeQueueFixtures,
	selectTab,
	type UatOrder
} from './antreanHelpers';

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
			/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts'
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
		const cached = typeof userId === 'string' ? await loadQueueSnapshot('samarinda', userId) : null;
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

test('failed status, checkout gate, and offline mount recovery retain durable orders', async ({
	page,
	context
}) => {
	await loginAsOwner(page);
	let transactionId = '';
	let gateTransactionId = '';
	let mountTransactionId = '';
	let recoveryPage: Page | undefined;
	try {
		const order = await checkoutUatOrder(page, 'UAT recovery fixture');
		transactionId = order.transactionId;
		await page.route('**/api/antrean/status', (route) =>
			route.fulfill({ status: 503, json: { message: 'Injected temporary outage' } })
		);
		await page.getByRole('button', { name: 'Lihat Antrean', exact: true }).click();
		await selectTab(page, 'Diproses');
		await page
			.locator('article', { hasText: order.customer })
			.getByRole('button', { name: /tandai selesai/i })
			.click();
		await expect(
			page.getByText(
				'Sebagian status belum tersinkron. Tekan Sinkronkan status untuk mencoba lagi.'
			)
		).toBeVisible();
		await page.getByRole('tab', { name: 'Selesai', exact: true }).click();
		const card = page.locator('article', { hasText: order.customer });
		await expect(card).toBeVisible();
		await expect(card.getByText('Belum tersinkron', { exact: true })).toBeVisible();
		await expect(card.getByText(order.orderLabel, { exact: true })).toBeVisible();
		await expect(card.getByText('Total Rp10.000')).toBeVisible();
		await page.reload();
		await expect(
			page.getByText(
				'Sebagian status belum tersinkron. Tekan Sinkronkan status untuk mencoba lagi.'
			)
		).toBeVisible();
		const doneTab = page.getByRole('tab', { name: 'Selesai', exact: true });
		await doneTab.click();
		await expect(doneTab).toHaveAttribute('aria-selected', 'true');
		await expect(card).toBeVisible();
		await page.unroute('**/api/antrean/status');
		await page
			.getByRole('button', { name: 'Sinkronkan ulang status pesanan', exact: true })
			.click();
		await expect(card.getByText('Belum tersinkron', { exact: true })).toHaveCount(0);
		const committed = await page.evaluate(async (id) => {
			const response = await fetch('/api/antrean?state=done&limit=100');
			const result = await response.json();
			return result.data.items.find((row: { transaction_id: string }) => row.transaction_id === id);
		}, transactionId);
		expect(committed.preparation_state).toBe('done');
		expect(committed.preparation_revision).toBe(1);
		const gateOrder = await checkoutUatOrder(page, `UAT checkout gate ${Date.now()}`);
		gateTransactionId = gateOrder.transactionId;
		const gate = await page.evaluate(async (id) => {
			const queueResponse = await fetch('/api/antrean?state=processing&limit=100');
			const queuePayload = await queueResponse.json();
			const row = queuePayload.data.items.find(
				(item: { transaction_id: string }) => item.transaction_id === id
			);
			const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
			const offline = await import(/* @vite-ignore */ '/src/lib/utils/offline.ts');
			const session = await import(/* @vite-ignore */ '/src/lib/auth/offlineSession.ts');
			const sync = await import(/* @vite-ignore */ '/src/lib/services/orderQueueSync.ts');
			const snapshot = session.readOfflineSessionSnapshot();
			const user = snapshot?.user as { id?: string; username?: string } | undefined;
			const queueId = `antrean-checkout-gate-${id}`;
			await offline.addPendingTransaction(
				{
					queue_id: queueId,
					type: 'pos_transaction',
					branch: 'samarinda',
					status: 'failed',
					failure_kind: 'auth',
					request: { idempotency_key: row.idempotency_key },
					receipt: { items: [{ nama: 'Jus fixture', jumlah: 1 }] }
				},
				'samarinda'
			);
			await local.saveStatusIntent({
				branch: 'samarinda',
				idempotency_key: row.idempotency_key,
				target: 'done',
				expected_revision: 0,
				userId: user?.id || user?.username || ''
			});
			const waiting = await sync.syncOrderStatusIntents('samarinda');
			const retained = await local.loadStatusIntents('samarinda');
			await offline.removePendingTransaction(queueId);
			const replayed = await sync.syncOrderStatusIntents('samarinda');
			const remaining = await local.loadStatusIntents('samarinda');
			return {
				key: row.idempotency_key,
				waiting,
				retained: retained.some(
					(intent: { idempotency_key: string }) => intent.idempotency_key === row.idempotency_key
				),
				replayed,
				remaining: remaining.some(
					(intent: { idempotency_key: string }) => intent.idempotency_key === row.idempotency_key
				)
			};
		}, gateTransactionId);
		expect(gate.waiting).toEqual({ synced: 0, failed: 0, conflicts: 0 });
		expect(gate.retained).toBe(true);
		expect(gate.replayed).toEqual({ synced: 1, failed: 0, conflicts: 0 });
		expect(gate.remaining).toBe(false);
		const gateCommit = await page.evaluate(async (key) => {
			const response = await fetch('/api/antrean?state=done&limit=100');
			const payload = await response.json();
			return payload.data.items.find(
				(item: { idempotency_key: string }) => item.idempotency_key === key
			);
		}, gate.key);
		expect(gateCommit).toMatchObject({ preparation_state: 'done', preparation_revision: 1 });
		const mountOrder = await checkoutUatOrder(page, `UAT mount recovery ${Date.now()}`);
		mountTransactionId = mountOrder.transactionId;
		const mountKey = await page.evaluate(async (id) => {
			const response = await fetch('/api/antrean?state=processing&limit=100');
			const payload = await response.json();
			return payload.data.items.find(
				(item: { transaction_id: string }) => item.transaction_id === id
			).idempotency_key as string;
		}, mountTransactionId);
		await page.goto('/antrean');
		await selectTab(page, 'Diproses');
		const mountCard = page.locator('article', { hasText: mountOrder.customer });
		await expect(mountCard).toBeVisible();
		await context.setOffline(true);
		await mountCard.getByRole('button', { name: /tandai selesai/i }).click();
		await expect(
			page.getByText('Status tersimpan di perangkat ini.', { exact: false })
		).toBeVisible();
		const offlineIntent = await page.evaluate(async (idempotencyKey) => {
			const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
			const intent = (await local.loadStatusIntents('samarinda')).find(
				(item: { idempotency_key: string }) => item.idempotency_key === idempotencyKey
			);
			return { target: intent?.target, inFlight: intent?.in_flight };
		}, mountKey);
		expect(offlineIntent).toEqual({ target: 'done', inFlight: undefined });
		await page.close();
		await context.setOffline(false);
		recoveryPage = await context.newPage();
		await recoveryPage.goto('/antrean');
		await expect
			.poll(() =>
				recoveryPage!.evaluate(async (idempotencyKey) => {
					const response = await fetch('/api/antrean?state=done&limit=100');
					const payload = await response.json();
					const row = payload.data.items.find(
						(item: { idempotency_key: string }) => item.idempotency_key === idempotencyKey
					);
					return row ? `${row.preparation_state}:${row.preparation_revision}` : 'not-committed';
				}, mountKey)
			)
			.toBe('done:1');
		await recoveryPage.getByRole('tab', { name: 'Selesai', exact: true }).click();
		const recoveredCard = recoveryPage.locator('article', { hasText: mountOrder.customer });
		await expect(recoveredCard).toBeVisible();
		await expect(recoveredCard.getByText('Belum tersinkron', { exact: true })).toHaveCount(0);
		const remainingIntents = await recoveryPage.evaluate(async () => {
			const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
			return (await local.loadStatusIntents('samarinda')).length;
		});
		expect(remainingIntents).toBe(0);
	} finally {
		await context.setOffline(false);
		const cleanupPage = recoveryPage && !recoveryPage.isClosed() ? recoveryPage : page;
		if (!page.isClosed()) await page.unroute('**/api/antrean/status');
		if (gateTransactionId) {
			await cleanupPage.evaluate(async (id) => {
				const offline = await import(/* @vite-ignore */ '/src/lib/utils/offline.ts');
				await offline.removePendingTransaction(`antrean-checkout-gate-${id}`);
			}, gateTransactionId);
			await cleanupTransaction(cleanupPage, gateTransactionId);
		}
		if (mountTransactionId) await cleanupTransaction(cleanupPage, mountTransactionId);
		if (transactionId) await cleanupTransaction(cleanupPage, transactionId);
	}
});

test('kiosk production survives offline completion, excludes reviews and waits for its sale', async ({
	page,
	context
}) => {
	await loginAsOwner(page);
	await routeQueueFixtures(page, 0);
	await page.goto('/antrean');
	await expect(page.getByRole('tab', { name: 'Masuk' })).toBeVisible();
	await context.setOffline(true);
	const id = 'offline-production-001';
	await page.evaluate(async (id) => {
		const path = '/src/lib/services/kioskSaleOutbox.ts';
		const { queueKioskSale, storeKioskSaleForReview } = await import(/* @vite-ignore */ path);
		const userId = JSON.parse(localStorage.getItem('zatiaras_session')!).user.id;
		const scope = { branch: 'samarinda', userId };
		const sale = {
			id,
			shiftId: 'shift-test',
			payment: 'tunai',
			cash: 10000,
			qrisConfirmed: false,
			customerName: 'Dina offline',
			lines: [
				{
					productId: 'jeruk',
					qty: 1,
					unitPrice: 10000,
					portion: 'jumbo',
					addOnIds: ['jelly'],
					gula: 'sedikit',
					es: 'tanpa',
					catatan: 'Pisahkan es'
				}
			]
		};
		await queueKioskSale(scope, sale, 1796040000000);
		await queueKioskSale(
			{ ...scope, branch: 'berau' },
			{ ...sale, id: 'other-branch' },
			1796040000000
		);
		await queueKioskSale(
			{ ...scope, userId: 'other' },
			{ ...sale, id: 'other-user' },
			1796040000000
		);
		await storeKioskSaleForReview(scope, { ...sale, id: 'needs-review' }, 'Konflik');
		window.dispatchEvent(new Event('kiosk-outbox-changed'));
	}, id);
	await selectTab(page, 'Diproses');
	const card = page.locator('article', { hasText: 'Dina offline' });
	await expect(card).toHaveCount(1);
	await expect(card).toContainText('Di HP ini');
	await expect(card).toContainText('Pisahkan es');
	await expect(
		page.getByRole('status', { name: '1 pesanan belum selesai dari data perangkat' })
	).toBeVisible();
	await card.getByRole('button', { name: 'Tandai selesai pesanan Dina offline' }).click();
	await expect(card).toHaveCount(0);
	await selectTab(page, 'Selesai');
	await expect(card).toHaveCount(1);
	let sent = 0;
	await page.route('**/api/antrean/status', async (route) => {
		sent++;
		await route.fulfill({ status: 404, json: {} });
	});
	await context.setOffline(false);
	await page.reload();
	await selectTab(page, 'Selesai');
	await expect(card).toHaveCount(1);
	expect(sent).toBe(0);
});

async function socketHealth(page: Page) {
	return page.evaluate(async () => {
		const client = await import(/* @vite-ignore */ '/src/lib/realtime/durableObjectClient.ts');
		return { ...client.getRealtimeHealth(), online: navigator.onLine };
	});
}

async function refreshBadge(page: Page) {
	return page.evaluate(async () => {
		const { orderQueueBadge } = await import(
			/* @vite-ignore */ '/src/lib/stores/orderQueueBadgeState.svelte.ts'
		);
		await orderQueueBadge.refresh();
		return { count: orderQueueBadge.count, source: orderQueueBadge.countSource };
	});
}

async function openBadgeSession(page: Page) {
	const sockets: WebSocketRoute[] = [];
	// Keep HTTP and the isolated D1 fixture live. Offline emulation alone does not drop an open WS.
	await page.routeWebSocket('**/api/realtime?*', (socket) => {
		sockets.push(socket);
		socket.onMessage((message) => {
			if (message === 'ping') socket.send('pong');
		});
	});
	await loginAsOwner(page);
	await expect
		.poll(() => socketHealth(page))
		.toMatchObject({ connected: true, branch: 'samarinda', online: true });
	const initial = await refreshBadge(page);
	expect(initial.source).toBe('server');
	await page.clock.install();
	await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 5000));
	return { sockets, initial: initial.count };
}

test('badge reconnect catches a missed checkout once without navigation or polling', async ({
	page,
	browser,
	baseURL
}) => {
	const sender = await browser.newPage({ baseURL });
	let order: UatOrder | undefined;
	try {
		await loginAsOwner(sender, 'queue-reconnect-sender');
		const { sockets, initial } = await openBadgeSession(page);
		const requests: URLSearchParams[] = [];
		let navigations = 0;
		page.on('framenavigated', (frame) => {
			if (frame === page.mainFrame()) navigations++;
		});
		page.on('request', (request) => {
			const url = new URL(request.url());
			if (url.pathname === '/api/antrean') requests.push(url.searchParams);
		});
		const connections = sockets.length;
		await sockets.at(-1)!.close({ code: 4001, reason: 'fixture interruption' });
		await expect
			.poll(() => socketHealth(page))
			.toMatchObject({ connected: false, reconnectAttempt: 1, online: true });
		order = await checkoutUatOrder(sender, 'UAT badge missed checkout');
		expect((await socketHealth(page)).connected).toBe(false);
		expect(sockets).toHaveLength(connections);
		expect(requests).toHaveLength(0);

		await page.clock.runFor(1000);
		await expect.poll(() => socketHealth(page)).toMatchObject({ connected: true, online: true });
		await page.clock.runFor(60);
		await expect(
			page.getByRole('status', { name: `${initial + 1} pesanan belum selesai`, exact: true })
		).toBeVisible();
		await page.clock.fastForward(31_000);
		expect(sockets).toHaveLength(connections + 1);
		expect(navigations).toBe(0);
		expect(requests).toHaveLength(1);
		const user = await page.evaluate(
			() => JSON.parse(localStorage.getItem('zatiaras_session')!).user.id
		);
		expect(Object.fromEntries(requests[0])).toMatchObject({
			count_only: '1',
			production: '1',
			branch: 'samarinda',
			user
		});
	} finally {
		if (order) await cleanupTransaction(sender, order.transactionId);
		await sender.close();
	}
});

test('badge keeps the coordinator scope when an earlier zero arrives during catch-up', async ({
	page
}) => {
	const { sockets } = await openBadgeSession(page);
	const requests: Array<string | null> = [];
	const held = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	await page.route('**/api/antrean?*', async (route) => {
		const params = new URL(route.request().url()).searchParams;
		const scope = params.get('production');
		requests.push(scope);
		const stale = requests.length === 2;
		if (stale) {
			held.resolve();
			await resume.promise;
		}
		const count = scope !== '1' || stale ? 0 : requests.length === 1 ? 4 : 6;
		await route.fulfill({
			json: { ok: true, data: { pending_count: count, production_pending: count > 0 } }
		});
	});
	const socket = sockets.at(-1)!;
	const signal = (branch_id: string) => {
		socket.send(JSON.stringify({ table: 'kiosk_production', branch_id }));
	};
	signal('berau');
	await expect.poll(async () => (await socketHealth(page)).lastMessageAt).toBeGreaterThan(0);
	await page.clock.runFor(350);
	expect(requests).toEqual([]);
	const before = (await socketHealth(page)).lastMessageAt;
	signal('samarinda');
	await expect.poll(async () => (await socketHealth(page)).lastMessageAt).toBeGreaterThan(before);
	await page.clock.runFor(350);
	await expect(page.getByRole('status', { name: '4 pesanan belum selesai' })).toBeVisible();
	const inFlight = refreshBadge(page);
	try {
		await held.promise;
		await page.evaluate(() => {
			const detail = { branch: 'samarinda', reconnect: true };
			window.dispatchEvent(new CustomEvent('realtime-connected', { detail }));
			window.dispatchEvent(new CustomEvent('realtime-connected', { detail }));
		});
	} finally {
		resume.resolve();
	}
	const intermediate = await inFlight;
	await page.clock.runFor(60);
	await expect.poll(() => requests.length).toBe(3);
	expect(requests).toEqual(['1', '1', '1']);
	expect(intermediate).toEqual({ count: 4, source: 'server' });
	await expect(page.getByRole('status', { name: '6 pesanan belum selesai' })).toBeVisible();
});
