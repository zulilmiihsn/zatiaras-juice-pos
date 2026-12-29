import { expect, test } from '@playwright/test';
import { loginAsOwner } from '../helpers';
import { checkoutUatOrder, cleanupTransaction } from '../antreanHelpers';

export function registerStatusReplay() {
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
				return queue.find(
					(item: { queue_id: string }) => item.queue_id === 'antrean-scope-fixture'
				);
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

	test('POS replay stops after the verified session branch changes mid-flight', async ({
		page
	}) => {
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
}
