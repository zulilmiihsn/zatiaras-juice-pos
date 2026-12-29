import { expect, test, type Page } from '@playwright/test';
import { loginAsOwner } from '../helpers';
import { checkoutUatOrder, cleanupTransaction, selectTab } from '../antreanHelpers';

export function registerStatusIntents() {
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
		const firstPosts: Array<{
			idempotency_key: string;
			target: string;
			expected_revision: number;
		}> = [];
		const secondPosts: Array<{
			idempotency_key: string;
			target: string;
			expected_revision: number;
		}> = [];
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
		const secondPosts: Array<{
			idempotency_key: string;
			target: string;
			expected_revision: number;
		}> = [];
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
}
