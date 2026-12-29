import { expect, test } from '@playwright/test';
import { loginAsOwner } from '../helpers';
import { checkoutUatOrder, cleanupTransaction, routeQueueFixtures } from '../antreanHelpers';

export function registerFailureRecovery() {
	test('status staging storage failure waits for a new explicit retry', async ({ page }) => {
		await page.goto('/login');
		const key = `antrean-stage-storage-${Date.now()}`;
		let statusPosts = 0;
		let statusBody: unknown;
		const csrfRoute = async (route: import('@playwright/test').Route) => {
			await route.fulfill({ json: { ok: true, token: 'csrf-fixture' } });
		};
		const statusRoute = async (route: import('@playwright/test').Route) => {
			statusPosts++;
			statusBody = route.request().postDataJSON();
			await route.fulfill({ status: 503, json: { message: 'Injected retry outage' } });
		};
		await page.route('**/api/csrf', csrfRoute);
		await page.route('**/api/antrean/status', statusRoute);
		try {
			const failed = await page.evaluate(async (idempotencyKey) => {
				const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
				const session = await import(/* @vite-ignore */ '/src/lib/auth/offlineSession.ts');
				const sync = await import(/* @vite-ignore */ '/src/lib/services/orderQueueSync.ts');
				session.persistOfflineSessionSnapshot(
					{
						id: 'uat-antrean-stage-storage',
						username: 'pemilik',
						role: 'pemilik',
						branch: 'samarinda'
					},
					Date.now() + 60_000
				);
				const card = {
					idempotency_key: idempotencyKey,
					buku_kas_id: `bk-${idempotencyKey}`,
					transaction_id: `transaction-${idempotencyKey}`,
					nominal: 10000,
					nomor_harian: 7,
					nama_pelanggan: 'Pelanggan staging failure',
					waktu: '2026-10-02T01:00:00.000Z',
					preparation_state: 'pending' as const,
					preparation_revision: 0,
					preparation_completed_at: null,
					items: [
						{ nama: 'Jus fixture', jumlah: 1, gula: null, es: null, catatan: null, tambahan: [] }
					],
					unsynced: false
				};
				await local.saveStatusIntent({
					branch: 'samarinda',
					idempotency_key: idempotencyKey,
					target: 'done',
					expected_revision: 0,
					userId: 'uat-antrean-stage-storage',
					card
				});
				const original = IDBDatabase.prototype.transaction;
				let failures = 0;
				IDBDatabase.prototype.transaction = function (...args: Parameters<typeof original>) {
					const names = Array.isArray(args[0]) ? args[0] : [args[0]];
					if (
						this.name === 'zatiaras-queue-v1' &&
						names.includes('order-queue') &&
						args[1] === 'readwrite' &&
						failures === 0
					) {
						failures++;
						throw new DOMException('Injected stage write failure', 'InvalidStateError');
					}
					return original.apply(this, args);
				};
				(window as Window & { restoreStageTransaction?: () => void }).restoreStageTransaction =
					() => {
						IDBDatabase.prototype.transaction = original;
					};
				const messages: string[] = [];
				const onMessage = (event: Event) => {
					messages.push((event as CustomEvent<{ kind: string }>).detail.kind);
				};
				window.addEventListener('antrean-sync-message', onMessage);
				const result = await sync.syncOrderStatusIntents('samarinda');
				window.removeEventListener('antrean-sync-message', onMessage);
				const intents = await local.loadStatusIntents('samarinda');
				return {
					result,
					failures,
					intentCount: intents.length,
					staged: Boolean(intents[0]?.in_flight),
					cardName: intents[0]?.card?.nama_pelanggan,
					message: messages.at(-1)
				};
			}, key);
			expect(failed).toEqual({
				result: { synced: 0, failed: 1, conflicts: 0 },
				failures: 1,
				intentCount: 1,
				staged: false,
				cardName: 'Pelanggan staging failure',
				message: 'storage'
			});
			expect(statusPosts).toBe(0);

			await page.evaluate(() =>
				(window as Window & { restoreStageTransaction?: () => void }).restoreStageTransaction?.()
			);
			const retryResponse = page.waitForResponse(
				(response) =>
					response.url().endsWith('/api/antrean/status') && response.request().method() === 'POST'
			);
			const retry = await page.evaluate(async () => {
				const sync = await import(/* @vite-ignore */ '/src/lib/services/orderQueueSync.ts');
				return await sync.syncOrderStatusIntents('samarinda');
			});
			expect(retry).toEqual({ synced: 0, failed: 1, conflicts: 0 });
			expect(statusPosts).toBe(1);
			const response = await retryResponse;
			expect(response.status()).toBe(503);
			expect(statusBody).toEqual({ idempotency_key: key, target: 'done', expected_revision: 0 });
			const retained = await page.evaluate(async (idempotencyKey) => {
				const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
				const intent = (await local.loadStatusIntents('samarinda')).find(
					(item: { idempotency_key: string }) => item.idempotency_key === idempotencyKey
				);
				return {
					stagedTarget: intent?.in_flight?.target,
					cardName: intent?.card?.nama_pelanggan
				};
			}, key);
			expect(retained).toEqual({
				stagedTarget: 'done',
				cardName: 'Pelanggan staging failure'
			});
		} finally {
			await page.evaluate(async (idempotencyKey) => {
				(window as Window & { restoreStageTransaction?: () => void }).restoreStageTransaction?.();
				const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
				const session = await import(/* @vite-ignore */ '/src/lib/auth/offlineSession.ts');
				const intent = (await local.loadStatusIntents('samarinda')).find(
					(item: { idempotency_key: string; in_flight?: unknown }) =>
						item.idempotency_key === idempotencyKey
				);
				if (intent?.in_flight) await local.rejectStagedStatusIntent('samarinda', intent.in_flight);
				else await local.removeStatusIntent('samarinda', idempotencyKey);
				session.clearOfflineSessionSnapshot();
			}, key);
			await page.unroute('**/api/antrean/status', statusRoute);
			await page.unroute('**/api/csrf', csrfRoute);
		}
	});

	test('failed queue refresh preserves the search pagination cursor', async ({ page }) => {
		await loginAsOwner(page);
		await routeQueueFixtures(page);
		await page.goto('/antrean');
		await expect(page.locator('article')).toHaveCount(50);
		await page.getByRole('button', { name: 'Cari pesanan', exact: true }).click();
		const search = page.getByPlaceholder('Cari nama / nomor, misal 001 haura...');
		await search.fill('Pelanggan fixture 51');
		await expect(page.getByText('Tidak ada yang cocok', { exact: true })).toBeVisible();
		let failedRefresh = false;
		const failOneRefresh = async (route: import('@playwright/test').Route) => {
			const url = new URL(route.request().url());
			if (!failedRefresh && url.searchParams.get('limit') === '50') {
				failedRefresh = true;
				await route.fulfill({ status: 503, json: { message: 'Temporary queue read failure' } });
				return;
			}
			await route.fallback();
		};
		await page.route('**/api/antrean?*', failOneRefresh);
		await page.getByRole('button', { name: 'Muat ulang Antrean', exact: true }).click();
		await expect(
			page.getByRole('button', { name: 'Muat lebih banyak', exact: true })
		).toBeVisible();
		await expect(search).toHaveValue('Pelanggan fixture 51');
		await page.getByRole('button', { name: 'Muat lebih banyak', exact: true }).click();
		await expect(page.locator('article', { hasText: 'Pelanggan fixture 51' })).toBeVisible();
		await page.unroute('**/api/antrean?*', failOneRefresh);
	});

	test('failed status rejection storage keeps its message and staged intent', async ({ page }) => {
		await loginAsOwner(page);
		const order = await checkoutUatOrder(page, `UAT rejection storage ${Date.now()}`);
		let statusResponses = 0;
		const statusRoute = async (route: import('@playwright/test').Route) => {
			statusResponses++;
			if (statusResponses === 1) {
				await route.fulfill({ status: 404, json: { message: 'Injected missing order' } });
				return;
			}
			await route.continue();
		};
		await page.route('**/api/antrean/status', statusRoute);
		try {
			const first = await page.evaluate(async (transactionId) => {
				const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
				const session = await import(/* @vite-ignore */ '/src/lib/auth/offlineSession.ts');
				const sync = await import(/* @vite-ignore */ '/src/lib/services/orderQueueSync.ts');
				const response = await fetch('/api/antrean?state=processing&limit=100');
				const payload = await response.json();
				const row = payload.data.items.find(
					(item: { transaction_id: string }) => item.transaction_id === transactionId
				);
				if (!row) throw new Error('UAT order is missing from the server queue');
				const snapshot = session.readOfflineSessionSnapshot();
				const user = snapshot?.user as { id?: string; username?: string } | undefined;
				await local.saveStatusIntent({
					branch: 'samarinda',
					idempotency_key: row.idempotency_key,
					target: 'done',
					expected_revision: row.preparation_revision,
					userId: user?.id || user?.username || ''
				});
				const original = IDBDatabase.prototype.transaction;
				let writes = 0;
				IDBDatabase.prototype.transaction = function (...args: Parameters<typeof original>) {
					const names = Array.isArray(args[0]) ? args[0] : [args[0]];
					if (
						this.name === 'zatiaras-queue-v1' &&
						names.includes('order-queue') &&
						args[1] === 'readwrite'
					) {
						writes++;
						if (writes === 2)
							throw new DOMException('Injected reject write failure', 'InvalidStateError');
					}
					return original.apply(this, args);
				};
				(window as Window & { restoreRejectTransaction?: () => void }).restoreRejectTransaction =
					() => {
						IDBDatabase.prototype.transaction = original;
					};
				const messages: string[] = [];
				const onMessage = (event: Event) => {
					messages.push((event as CustomEvent<{ kind: string }>).detail.kind);
				};
				window.addEventListener('antrean-sync-message', onMessage);
				const result = await sync.syncOrderStatusIntents('samarinda');
				window.removeEventListener('antrean-sync-message', onMessage);
				const intent = (await local.loadStatusIntents('samarinda')).find(
					(item: { idempotency_key: string }) => item.idempotency_key === row.idempotency_key
				);
				return {
					result,
					writes,
					message: messages.at(-1),
					target: intent?.target,
					stagedTarget: intent?.in_flight?.target
				};
			}, order.transactionId);
			expect(first).toEqual({
				result: { synced: 0, failed: 1, conflicts: 0 },
				writes: 3,
				message: 'storage',
				target: 'done',
				stagedTarget: 'done'
			});
			expect(statusResponses).toBe(1);

			await page.evaluate(() =>
				(window as Window & { restoreRejectTransaction?: () => void }).restoreRejectTransaction?.()
			);
			const retry = await page.evaluate(async () => {
				const sync = await import(/* @vite-ignore */ '/src/lib/services/orderQueueSync.ts');
				return await sync.syncOrderStatusIntents('samarinda');
			});
			expect(retry).toEqual({ synced: 1, failed: 0, conflicts: 0 });
			expect(statusResponses).toBe(2);
			const committed = await page.evaluate(async (transactionId) => {
				const response = await fetch('/api/antrean?state=done&limit=100');
				const payload = await response.json();
				return payload.data.items.find(
					(item: { transaction_id: string }) => item.transaction_id === transactionId
				);
			}, order.transactionId);
			expect(committed).toMatchObject({ preparation_state: 'done', preparation_revision: 1 });
		} finally {
			await page.evaluate(() =>
				(window as Window & { restoreRejectTransaction?: () => void }).restoreRejectTransaction?.()
			);
			await page.unroute('**/api/antrean/status', statusRoute);
			await cleanupTransaction(page, order.transactionId);
		}
	});
}
