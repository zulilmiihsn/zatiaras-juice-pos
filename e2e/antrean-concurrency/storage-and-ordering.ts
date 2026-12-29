import { expect, test } from '@playwright/test';
import { loginAsOwner } from '../helpers';
import {
	checkoutUatOrder,
	cleanupTransaction,
	queueFixtures,
	routeQueueFixtures
} from '../antreanHelpers';

export function registerStorageAndOrdering() {
	test('status flight drains an intent saved during its final IndexedDB reread', async ({
		page
	}) => {
		await loginAsOwner(page);
		const first = await checkoutUatOrder(page, `UAT flight first ${Date.now()}`);
		const second = await checkoutUatOrder(page, `UAT flight second ${Date.now()}`);
		const transactionIds = [first.transactionId, second.transactionId];
		try {
			await page.evaluate(async (ids) => {
				const localPath = '/src/lib/utils/orderQueueLocal.ts';
				const sessionPath = '/src/lib/auth/offlineSession.ts';
				const syncPath = '/src/lib/services/orderQueueSync.ts';
				const statePath = '/src/lib/stores/orderQueueState.svelte.ts';
				const local = await import(/* @vite-ignore */ localPath);
				const session = await import(/* @vite-ignore */ sessionPath);
				const sync = await import(/* @vite-ignore */ syncPath);
				const state = await import(/* @vite-ignore */ statePath);
				await state.orderQueueBadge.refresh();
				state.orderQueueBadge.dispose();
				const response = await fetch('/api/antrean?state=processing&limit=100');
				const payload = await response.json();
				const keys = ids.map(
					(id) =>
						payload.data.items.find(
							(item: { transaction_id: string }) => item.transaction_id === id
						).idempotency_key as string
				);
				const snapshot = session.readOfflineSessionSnapshot();
				const user = snapshot?.user as { id?: string; username?: string } | undefined;
				const userId = user?.id || user?.username || '';
				const originalGet = IDBObjectStore.prototype.get;
				let emptyReads = 0;
				IDBObjectStore.prototype.get = function (...args: Parameters<typeof originalGet>) {
					const request = originalGet.apply(this, args);
					if (
						this.name === 'order-queue' &&
						args[0] === 'antrean-intents:samarinda' &&
						this.transaction.mode === 'readonly'
					) {
						request.addEventListener(
							'success',
							() => {
								if (!Array.isArray(request.result) || request.result.length !== 0) return;
								emptyReads++;
								if (emptyReads !== 2) return;
								const root = window as Window & {
									finalIntentReadObserved?: boolean;
									finalIntentRace?: Promise<unknown>;
								};
								root.finalIntentReadObserved = true;
								const write = local.saveStatusIntent({
									branch: 'samarinda',
									idempotency_key: keys[1],
									target: 'done',
									expected_revision: 0,
									userId
								});
								const joined = sync.syncOrderStatusIntents('samarinda');
								root.finalIntentRace = Promise.all([write, joined]);
							},
							{ once: true }
						);
					}
					return request;
				};
				(window as Window & { restoreIntentRead?: () => void }).restoreIntentRead = () => {
					IDBObjectStore.prototype.get = originalGet;
				};
				await local.saveStatusIntent({
					branch: 'samarinda',
					idempotency_key: keys[0],
					target: 'done',
					expected_revision: 0,
					userId
				});
				const completion = sync.syncOrderStatusIntents('samarinda');
				(window as Window & { queueFlightCompletion?: Promise<unknown> }).queueFlightCompletion =
					completion;
			}, transactionIds);

			const result = await page.evaluate(async () => {
				const root = window as Window & {
					queueFlightCompletion?: Promise<unknown>;
					finalIntentRace?: Promise<unknown>;
					finalIntentReadObserved?: boolean;
				};
				return {
					completion: await root.queueFlightCompletion,
					race: await root.finalIntentRace,
					rereadObserved: root.finalIntentReadObserved
				};
			});
			expect(result.completion).toEqual({ synced: 2, failed: 0, conflicts: 0 });
			expect((result.race as unknown[])[1]).toEqual(result.completion);
			expect(result.rereadObserved).toBe(true);
			const committed = await page.evaluate(async (ids) => {
				const response = await fetch('/api/antrean?state=done&limit=100');
				const payload = await response.json();
				return ids.map((id) =>
					payload.data.items.find((item: { transaction_id: string }) => item.transaction_id === id)
				);
			}, transactionIds);
			expect(
				committed.map((row: { preparation_revision: number }) => row.preparation_revision)
			).toEqual([1, 1]);
			const intents = await page.evaluate(async () => {
				const localPath = '/src/lib/utils/orderQueueLocal.ts';
				const local = await import(/* @vite-ignore */ localPath);
				return await local.loadStatusIntents('samarinda');
			});
			expect(intents).toHaveLength(0);
		} finally {
			await page.evaluate(() => {
				(window as Window & { restoreIntentRead?: () => void }).restoreIntentRead?.();
			});
			await Promise.all(transactionIds.map((id) => cleanupTransaction(page, id)));
		}
	});

	test('IndexedDB transaction failures preserve cards and report an unknown device badge', async ({
		page
	}) => {
		await loginAsOwner(page);
		await routeQueueFixtures(page, 2);
		await page.goto('/antrean');
		await expect(page.locator('article')).toHaveCount(2);
		await page.evaluate(() => {
			const original = IDBDatabase.prototype.transaction;
			// Deliberately inject a real IndexedDB boundary failure, not a memory persistence mock.
			IDBDatabase.prototype.transaction = function (...args: Parameters<typeof original>) {
				if (
					this.name === 'zatiaras-queue-v1' &&
					(typeof args[0] === 'string'
						? args[0] === 'order-queue'
						: Array.from(args[0]).includes('order-queue'))
				) {
					throw new DOMException('Injected storage failure', 'InvalidStateError');
				}
				return original.apply(this, args);
			};
			(window as Window & { restoreQueueTransaction?: () => void }).restoreQueueTransaction =
				() => {
					IDBDatabase.prototype.transaction = original;
				};
		});
		try {
			await page
				.locator('article', { hasText: 'Pelanggan fixture 1' })
				.getByRole('button', { name: /tandai selesai/i })
				.click();
			await expect(
				page.getByText(
					'Penyimpanan perubahan status tidak dapat dibaca. Coba lagi tanpa menghapus data perangkat.'
				)
			).toBeVisible();
			await expect(page.locator('article', { hasText: 'Pelanggan fixture 1' })).toBeVisible();
			await expect(
				page
					.locator('article', { hasText: 'Pelanggan fixture 1' })
					.getByText('Belum tersinkron', { exact: true })
			).toHaveCount(0);
			const rejected = await page.evaluate(async () => {
				// Browser Vite boundary cannot be imported statically in the Node test runner.
				const path = '/src/lib/utils/orderQueueLocal.ts';
				const queue = await import(/* @vite-ignore */ path);
				try {
					await queue.loadStatusIntents('samarinda');
					return false;
				} catch {
					return true;
				}
			});
			expect(rejected).toBe(true);
			await page.evaluate(async () => {
				const state = await import(/* @vite-ignore */ '/src/lib/stores/orderQueueState.svelte.ts');
				await state.orderQueueBadge.refresh();
			});
			await expect(page.getByRole('status', { name: 'Jumlah antrean belum diketahui' })).toHaveText(
				'?'
			);
			await expect(page.getByRole('status', { name: /0 pesanan belum selesai/ })).toHaveCount(0);
		} finally {
			await page.evaluate(() =>
				(window as Window & { restoreQueueTransaction?: () => void }).restoreQueueTransaction?.()
			);
		}
	});

	test('completion metadata controls queue ordering and online projection is not capped', async ({
		page
	}) => {
		await page.goto('/login');
		const result = await page.evaluate(async (fixtures) => {
			// Actual browser module boundary: this module uses the browser IndexedDB stores.
			const path = '/src/lib/utils/orderQueueCards.ts';
			const queue = await import(/* @vite-ignore */ path);
			const doneRows = fixtures.map((row, index) => ({
				...row,
				preparation_state: 'done',
				preparation_completed_at:
					index < 2 ? '2026-10-02T05:00:00.000Z' : '2026-10-02T04:00:00.000Z'
			}));
			const doneOrder = queue
				.mergeQueueWithLocal(doneRows, [], [], 'samarinda', 'fixture-user')
				.map((card: { idempotency_key: string; waktu: string }) => ({
					key: card.idempotency_key,
					waktu: card.waktu
				}));
			const pendingRows = fixtures.slice(0, 3).map((row, index) => ({
				...row,
				waktu: index < 2 ? '2026-10-02T01:00:00.000Z' : '2026-10-02T01:01:00.000Z'
			}));
			const pendingOrder = queue
				.mergeQueueWithLocal(pendingRows, [], [], 'samarinda', 'fixture-user')
				.map((card: { idempotency_key: string }) => card.idempotency_key);
			const overlay = queue.mergeQueueWithLocal(
				[fixtures[0]],
				[],
				[
					{
						branch: 'samarinda',
						idempotency_key: fixtures[0].idempotency_key,
						target: 'done',
						expected_revision: 0,
						userId: 'fixture-user',
						updated_at: Date.UTC(2026, 9, 2, 10, 0)
					}
				],
				'samarinda',
				'fixture-user'
			)[0];
			return {
				doneOrder: doneOrder.slice(0, 3),
				doneLength: doneOrder.length,
				pendingOrder,
				overlay: {
					state: overlay.preparation_state,
					completedAt: overlay.preparation_completed_at,
					waktu: overlay.waktu,
					nominal: overlay.nominal
				}
			};
		}, queueFixtures(201));
		expect(result.doneOrder.map((row: { key: string }) => row.key)).toEqual([
			'antrean-fixture-0002',
			'antrean-fixture-0001',
			'antrean-fixture-0201'
		]);
		expect(result.doneLength).toBe(201);
		expect(result.doneOrder[0].waktu).toBe('2026-10-02T01:01:00.000Z');
		expect(result.pendingOrder).toEqual([
			'antrean-fixture-0001',
			'antrean-fixture-0002',
			'antrean-fixture-0003'
		]);
		expect(result.overlay).toEqual({
			state: 'done',
			completedAt: '2026-10-02T10:00:00.000Z',
			waktu: '2026-10-02T01:00:00.000Z',
			nominal: 10000
		});
	});

	test('online queue keeps 201 loaded rows while the offline snapshot caps at the oldest 200', async ({
		page,
		context
	}) => {
		await loginAsOwner(page);
		await routeQueueFixtures(page, 201);
		await page.goto('/antrean');
		await expect(page.locator('article')).toHaveCount(50);
		for (const expectedCount of [100, 150, 200, 201]) {
			await page.getByRole('button', { name: 'Muat lebih banyak', exact: true }).click();
			await expect(page.locator('article')).toHaveCount(expectedCount);
		}
		const snapshot = await page.evaluate(async () => {
			const queue = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueSnapshot.ts');
			const session = await import(/* @vite-ignore */ '/src/lib/auth/offlineSession.ts');
			const current = session.readOfflineSessionSnapshot();
			const user = current?.user as { id?: string; username?: string } | undefined;
			const userId = user?.id || user?.username || '';
			const saved = await queue.loadQueueSnapshot('samarinda', userId);
			return {
				pendingCount: saved?.pending_count,
				keys: saved?.items.map((item: { idempotency_key: string }) => item.idempotency_key) ?? []
			};
		});
		expect(snapshot.pendingCount).toBe(201);
		expect(snapshot.keys).toHaveLength(200);
		expect(snapshot.keys[0]).toBe('antrean-fixture-0001');
		expect(snapshot.keys.at(-1)).toBe('antrean-fixture-0200');
		await context.setOffline(true);
		try {
			await page.getByRole('tab', { name: /^Masuk/ }).click();
			await expect(page.locator('article')).toHaveCount(200);
			await expect(
				page.getByText('200 pesanan belum selesai tersimpan di perangkat ini')
			).toBeVisible();
			await expect(
				page.getByRole('status', { name: '200 pesanan belum selesai dari data perangkat' })
			).toHaveText('99+');
		} finally {
			await context.setOffline(false);
		}
	});

	test('obsolete pending response cannot replace a newer view or offline snapshot', async ({
		page,
		context
	}) => {
		await loginAsOwner(page);
		let release: (() => Promise<void>) | undefined;
		let held = false;
		await page.route('**/api/antrean?*', async (route) => {
			const url = new URL(route.request().url());
			const old = !held && url.searchParams.get('limit') === '50';
			const items = old ? queueFixtures(1) : queueFixtures(2).slice(1);
			if (old) {
				held = true;
				await new Promise<void>((resolve) => {
					release = async () => {
						release = undefined;
						await route.fulfill({
							json: {
								ok: true,
								data: {
									items,
									pending_count: 1,
									hasMore: false,
									nextCursor: null
								}
							}
						});
						resolve();
					};
				});
			} else {
				await route.fulfill({
					json: {
						ok: true,
						data: {
							items,
							pending_count: 1,
							hasMore: false,
							nextCursor: null
						}
					}
				});
			}
		});
		try {
			await page.goto('/antrean');
			await expect.poll(() => Boolean(release)).toBe(true);
			await page.getByRole('button', { name: 'Muat ulang Antrean', exact: true }).click();
			await expect(page.locator('article', { hasText: 'Pelanggan fixture 2' })).toBeVisible();
			await release?.();
			await context.setOffline(true);
			await page.getByRole('button', { name: 'Muat ulang Antrean', exact: true }).click();
			await expect(page.locator('article', { hasText: 'Pelanggan fixture 2' })).toBeVisible();
			await expect(page.locator('article', { hasText: 'Pelanggan fixture 1' })).toHaveCount(0);
		} finally {
			await release?.();
			await context.setOffline(false);
		}
	});
}
