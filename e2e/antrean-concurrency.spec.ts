import { expect, test, type Page } from '@playwright/test';
import { loginAsOwner } from './helpers';
import {
	checkoutUatOrder,
	cleanupTransaction,
	queueFixtures,
	routeQueueFixtures,
	selectTab
} from './antreanHelpers';

test('latest target waits for staged predecessor before the original request commits', async ({
	page,
	context
}) => {
	await loginAsOwner(page);
	const order = await checkoutUatOrder(page, `UAT staged predecessor ${Date.now()}`);
	let releaseFirstRequest!: () => void;
	let signalFirstRequest!: () => void;
	let signalFirstResponse!: () => void;
	let releaseSecondRequest!: () => void;
	let signalSecondRequest!: () => void;
	let signalSecondResponse!: () => void;
	const holdFirstRequest = new Promise<void>((resolve) => (releaseFirstRequest = resolve));
	const firstRequest = new Promise<void>((resolve) => (signalFirstRequest = resolve));
	const firstResponse = new Promise<void>((resolve) => (signalFirstResponse = resolve));
	const holdSecondRequest = new Promise<void>((resolve) => (releaseSecondRequest = resolve));
	const secondRequest = new Promise<void>((resolve) => (signalSecondRequest = resolve));
	const secondResponse = new Promise<void>((resolve) => (signalSecondResponse = resolve));
	const firstPosts: Array<{ idempotency_key: string; target: string; expected_revision: number }> =
		[];
	const secondPosts: Array<{ idempotency_key: string; target: string; expected_revision: number }> =
		[];
	let firstResponseStatus = 0;
	let firstRouteStarted = false;
	let secondRouteStarted = false;
	let secondTab: Page | undefined;
	try {
		await page.goto('/antrean');
		await selectTab(page, 'Diproses');
		const card = page.locator('article', { hasText: order.customer });
		await expect(card).toBeVisible();
		await page.route('**/api/antrean/status', async (route) => {
			firstPosts.push(route.request().postDataJSON() as (typeof firstPosts)[number]);
			if (firstPosts.length === 1) {
				firstRouteStarted = true;
				signalFirstRequest();
				await holdFirstRequest;
			}
			try {
				const response = await route.fetch();
				firstResponseStatus = response.status();
				await route.fulfill({ response });
			} finally {
				signalFirstResponse();
			}
		});
		await card.getByRole('button', { name: /tandai selesai/i }).click();
		await firstRequest;
		expect(firstPosts[0]).toMatchObject({ target: 'done', expected_revision: 0 });
		const stagedBeforeCommit = await page.evaluate(async (transactionId) => {
			const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
			const response = await fetch('/api/antrean?state=processing&limit=100');
			const payload = await response.json();
			const key = payload.data.items.find(
				(item: { transaction_id: string }) => item.transaction_id === transactionId
			).idempotency_key;
			const intent = (await local.loadStatusIntents('samarinda')).find(
				(item: { idempotency_key: string }) => item.idempotency_key === key
			);
			const row = payload.data.items.find(
				(item: { idempotency_key: string }) => item.idempotency_key === key
			);
			return {
				serverRevision: row.preparation_revision,
				serverState: row.preparation_state,
				desiredTarget: intent?.target,
				stagedTarget: intent?.in_flight?.target,
				stagedRevision: intent?.in_flight?.expected_revision,
				key
			};
		}, order.transactionId);
		expect(stagedBeforeCommit).toMatchObject({
			serverRevision: 0,
			serverState: 'processing',
			desiredTarget: 'done',
			stagedTarget: 'done',
			stagedRevision: 0
		});

		secondTab = await context.newPage();
		await secondTab.goto('/login');
		await secondTab.route('**/api/antrean/status', async (route) => {
			secondPosts.push(route.request().postDataJSON() as (typeof secondPosts)[number]);
			if (secondPosts.length === 1) {
				secondRouteStarted = true;
				signalSecondRequest();
				await holdSecondRequest;
			}
			try {
				await route.continue();
			} finally {
				signalSecondResponse();
			}
		});
		const secondSync = secondTab.evaluate(async (idempotencyKey) => {
			const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
			const session = await import(/* @vite-ignore */ '/src/lib/auth/offlineSession.ts');
			const sync = await import(/* @vite-ignore */ '/src/lib/services/orderQueueSync.ts');
			const existing = (await local.loadStatusIntents('samarinda')).find(
				(item: { idempotency_key: string }) => item.idempotency_key === idempotencyKey
			);
			const snapshot = session.readOfflineSessionSnapshot();
			const user = snapshot?.user as { id?: string; username?: string } | undefined;
			await local.saveStatusIntent({
				branch: 'samarinda',
				idempotency_key: idempotencyKey,
				target: 'pending',
				expected_revision: 0,
				userId: user?.id || user?.username || '',
				card: existing?.card
			});
			return await sync.syncOrderStatusIntents('samarinda');
		}, stagedBeforeCommit.key);
		await secondRequest;
		expect(secondPosts[0]).toMatchObject({
			idempotency_key: stagedBeforeCommit.key,
			target: 'done',
			expected_revision: 0
		});
		const stillPending = await page.evaluate(async (key) => {
			const response = await fetch('/api/antrean?state=processing&limit=100');
			const payload = await response.json();
			return payload.data.items.find(
				(item: { idempotency_key: string }) => item.idempotency_key === key
			);
		}, stagedBeforeCommit.key);
		expect(stillPending).toMatchObject({
			preparation_state: 'processing',
			preparation_revision: 0
		});

		releaseSecondRequest();
		const syncResult = await secondSync;
		await secondResponse;
		expect(syncResult).toEqual({ synced: 2, failed: 0, conflicts: 0 });
		expect(secondPosts).toEqual([
			{
				idempotency_key: stagedBeforeCommit.key,
				target: 'done',
				expected_revision: 0
			},
			{
				idempotency_key: stagedBeforeCommit.key,
				target: 'pending',
				expected_revision: 1
			}
		]);
		const finalState = await page.evaluate(async (key) => {
			const response = await fetch('/api/antrean?state=pending&limit=100');
			const payload = await response.json();
			return payload.data.items.find(
				(item: { idempotency_key: string }) => item.idempotency_key === key
			);
		}, stagedBeforeCommit.key);
		expect(finalState).toMatchObject({
			preparation_state: 'pending',
			preparation_revision: 2
		});
		const remainingIntents = await secondTab.evaluate(async () => {
			const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
			return await local.loadStatusIntents('samarinda');
		});
		expect(remainingIntents).toHaveLength(0);

		releaseFirstRequest();
		await firstResponse;
		expect(firstResponseStatus).toBe(409);
	} finally {
		releaseFirstRequest();
		releaseSecondRequest();
		if (firstRouteStarted) await firstResponse;
		if (secondRouteStarted) await secondResponse;
		await page.unroute('**/api/antrean/status').catch(() => {});
		if (secondTab) {
			await secondTab.unroute('**/api/antrean/status').catch(() => {});
			await secondTab.close();
		}
		await cleanupTransaction(page, order.transactionId);
	}
});

test('latest status from another tab survives a committed request with a lost response', async ({
	page,
	context
}) => {
	await loginAsOwner(page);
	const order = await checkoutUatOrder(page, `UAT cross tab ${Date.now()}`);
	let firstCommitStatus = 0;
	let firstRoutesStarted = 0;
	let firstRoutesFinished = 0;
	let signalFirstCommit!: () => void;
	let releaseFirstResponse!: () => void;
	let signalFirstResponseHandled!: () => void;
	const firstCommit = new Promise<void>((resolve) => (signalFirstCommit = resolve));
	const holdFirstResponse = new Promise<void>((resolve) => (releaseFirstResponse = resolve));
	const firstResponseHandled = new Promise<void>(
		(resolve) => (signalFirstResponseHandled = resolve)
	);
	let secondTab: Page | undefined;
	let secondRoutesStarted = 0;
	let secondRoutesFinished = 0;
	let signalSecondRequest!: () => void;
	let releaseSecondRequest!: () => void;
	let signalSecondResponseHandled!: () => void;
	const secondRequest = new Promise<void>((resolve) => (signalSecondRequest = resolve));
	const holdSecondRequest = new Promise<void>((resolve) => (releaseSecondRequest = resolve));
	const secondResponseHandled = new Promise<void>(
		(resolve) => (signalSecondResponseHandled = resolve)
	);
	const secondPosts: Array<{ idempotency_key: string; target: string; expected_revision: number }> =
		[];
	let hasFailure = false;
	let primaryFailure: unknown;
	try {
		const key = await page.evaluate(async (id) => {
			const response = await fetch('/api/antrean?state=processing&limit=100');
			const payload = await response.json();
			return payload.data.items.find(
				(item: { transaction_id: string }) => item.transaction_id === id
			).idempotency_key as string;
		}, order.transactionId);
		await page.goto('/antrean');
		await selectTab(page, 'Diproses');
		const originalCard = page.locator('article', { hasText: order.customer });
		await expect(originalCard).toBeVisible();
		await page.route('**/api/antrean/status', async (route) => {
			const first = ++firstRoutesStarted === 1;
			try {
				const response = await route.fetch();
				if (first) {
					firstCommitStatus = response.status();
					signalFirstCommit();
				}
				await holdFirstResponse;
				await route.fulfill({
					status: 502,
					json: { message: 'Injected response loss after commit' }
				});
			} finally {
				firstRoutesFinished++;
				if (first) signalFirstResponseHandled();
			}
		});
		await originalCard.getByRole('button', { name: /tandai selesai/i }).click();
		await firstCommit;
		expect(firstCommitStatus).toBe(200);

		secondTab = await context.newPage();
		await secondTab.route('**/api/antrean/status', async (route) => {
			const first = ++secondRoutesStarted === 1;
			try {
				secondPosts.push(route.request().postDataJSON() as (typeof secondPosts)[number]);
				if (first) {
					signalSecondRequest();
					await holdSecondRequest;
				}
				await route.continue();
			} finally {
				secondRoutesFinished++;
				if (first) signalSecondResponseHandled();
			}
		});
		await secondTab.goto('/');
		await secondTab.evaluate(async (idempotencyKey) => {
			const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
			const session = await import(/* @vite-ignore */ '/src/lib/auth/offlineSession.ts');
			const sync = await import(/* @vite-ignore */ '/src/lib/services/orderQueueSync.ts');
			const snapshot = session.readOfflineSessionSnapshot();
			const user = snapshot?.user as { id?: string; username?: string } | undefined;
			await local.saveStatusIntent({
				branch: 'samarinda',
				idempotency_key: idempotencyKey,
				target: 'pending',
				expected_revision: 1,
				userId: user?.id || user?.username || ''
			});
			void sync.syncOrderStatusIntents('samarinda');
		}, key);
		await secondRequest;
		expect(secondPosts[0]).toMatchObject({
			idempotency_key: key,
			target: 'done',
			expected_revision: 0
		});
		const latestIntent = await secondTab.evaluate(async (idempotencyKey) => {
			const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
			const intent = (await local.loadStatusIntents('samarinda')).find(
				(item: { idempotency_key: string }) => item.idempotency_key === idempotencyKey
			);
			return { target: intent?.target, inFlightTarget: intent?.in_flight?.target };
		}, key);
		expect(latestIntent).toEqual({ target: 'pending', inFlightTarget: 'done' });

		releaseSecondRequest();
		await secondResponseHandled;
		await expect
			.poll(() =>
				page.evaluate(async (idempotencyKey) => {
					const response = await fetch('/api/antrean?state=pending&limit=100');
					const payload = await response.json();
					const item = payload.data.items.find(
						(row: { idempotency_key: string }) => row.idempotency_key === idempotencyKey
					);
					return item ? `${item.preparation_state}:${item.preparation_revision}` : 'not-pending';
				}, key)
			)
			.toBe('pending:2');

		// Retries in another tab may repeat the same idempotent POST; committed revision is the contract.
		releaseFirstResponse();
		await firstResponseHandled;
		await expect(
			page.getByText(
				'Sebagian status belum tersinkron. Tekan Sinkronkan status untuk mencoba lagi.'
			)
		).toBeVisible();
		// Intent cleanup in shared IndexedDB is async after both responses; the contract is that
		// the superseded intent eventually drains; a single read can race the acknowledgement.
		await expect
			.poll(() =>
				page.evaluate(async () => {
					const local = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
					return (await local.loadStatusIntents('samarinda')).length;
				})
			)
			.toBe(0);
	} catch (error) {
		hasFailure = true;
		primaryFailure = error;
	} finally {
		releaseSecondRequest();
		releaseFirstResponse();
		// One completed-response promise cannot own later replays. Remove routing and wait
		// for every active callback before closing a tab or deleting its transaction.
		const drained = await Promise.allSettled([
			page.unrouteAll({ behavior: 'wait' }),
			...(secondTab ? [secondTab.unrouteAll({ behavior: 'wait' })] : [])
		]);
		const closed = await Promise.allSettled(secondTab ? [secondTab.close()] : []);
		// If shutdown is unconfirmed, leave the owned row for runner teardown instead of racing a replay.
		const cleaned = await Promise.allSettled(
			[...drained, ...closed].every((result) => result.status === 'fulfilled')
				? [cleanupTransaction(page, order.transactionId)]
				: []
		);
		if (!hasFailure) {
			const failure = [...drained, ...cleaned, ...closed].find(
				(result) => result.status === 'rejected'
			);
			if (failure?.status === 'rejected') {
				hasFailure = true;
				primaryFailure = failure.reason;
			}
		}
	}
	if (hasFailure) throw primaryFailure;
	expect(firstRoutesStarted).toBeGreaterThanOrEqual(1);
	expect(secondRoutesStarted).toBeGreaterThanOrEqual(2);
	expect(firstRoutesFinished).toBe(firstRoutesStarted);
	expect(secondRoutesFinished).toBe(secondRoutesStarted);
});

test('status flight drains an intent saved during its final IndexedDB reread', async ({ page }) => {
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
					payload.data.items.find((item: { transaction_id: string }) => item.transaction_id === id)
						.idempotency_key as string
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
		(window as Window & { restoreQueueTransaction?: () => void }).restoreQueueTransaction = () => {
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
		const path = '/src/lib/utils/orderQueueLocal.ts';
		const queue = await import(/* @vite-ignore */ path);
		const doneRows = fixtures.map((row, index) => ({
			...row,
			preparation_state: 'done',
			preparation_completed_at: index < 2 ? '2026-10-02T05:00:00.000Z' : '2026-10-02T04:00:00.000Z'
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
		const queue = await import(/* @vite-ignore */ '/src/lib/utils/orderQueueLocal.ts');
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
	await expect(page.getByRole('button', { name: 'Muat lebih banyak', exact: true })).toBeVisible();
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
