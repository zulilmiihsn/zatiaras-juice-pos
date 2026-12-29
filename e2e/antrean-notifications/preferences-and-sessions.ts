import { expect, test } from '@playwright/test';
import { gotoHydrated, ownerUsernameForTest } from '../helpers';
import {
	waitForNotificationSettings,
	login,
	device,
	local,
	wake,
	checkout,
	cleanup,
	reloginTest
} from './support';

export function registerPreferencesAndSessions() {
	// Preferensi suara milik profil browser; reload saat verifikasi sesi
	// notifikasi gagal tidak boleh menampilkan default "aktif".
	test('Antrean sound switch keeps the stored preference when notification session check fails after reload', async ({
		browser,
		baseURL
	}) => {
		const a = await device(browser, baseURL);
		try {
			const sound = a.page.getByRole('switch', { name: 'Suara pesanan baru' });
			await sound.uncheck();
			await expect
				.poll(() =>
					a.page.evaluate(async () => {
						const path = '/src/lib/utils/orderNotificationLocal.ts';
						const module = await import(/* @vite-ignore */ path);
						return module.readNotificationSound();
					})
				)
				.toBe(false);
			// Guard halaman tetap memakai /api/session asli; hanya pemeriksaan sesi milik
			// layanan notifikasi (dikenali dari stack modul dev yang tidak di-bundle) gagal.
			await a.page.addInitScript(() => {
				const original = window.fetch.bind(window);
				const observed = window as typeof window & { notificationSessionFailures: number };
				observed.notificationSessionFailures = 0;
				window.fetch = (input, init) => {
					const url =
						typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
					if (
						new URL(url, location.href).pathname === '/api/session' &&
						new Error().stack?.includes('orderNotificationService')
					) {
						observed.notificationSessionFailures++;
						return Promise.resolve(new Response('', { status: 503 }));
					}
					return original(input, init);
				};
			});
			await a.page.reload({ waitUntil: 'domcontentloaded' });
			await expect(a.page.getByText('Sesi notifikasi belum dapat diperiksa.')).toBeVisible();
			expect(
				await a.page.evaluate(
					() =>
						(window as typeof window & { notificationSessionFailures: number })
							.notificationSessionFailures
				)
			).toBeGreaterThan(0);
			await expect(sound).toBeEnabled();
			await expect(sound).not.toBeChecked();

			// Baris preferensi rusak: kontrol tetap bisa dipakai dan menimpa baris itu.
			await a.page.evaluate(
				() =>
					new Promise<void>((resolve, reject) => {
						const open = indexedDB.open('zatiaras-antrean-notifications-v1');
						open.onerror = () => reject(open.error);
						open.onsuccess = () => {
							const tx = open.result.transaction('notifications', 'readwrite');
							tx.objectStore('notifications').put(
								{ enabled: 'yes', revision: 'x' },
								'sound-preference'
							);
							tx.oncomplete = () => resolve();
							tx.onerror = () => reject(tx.error);
						};
					})
			);
			await a.page.reload({ waitUntil: 'domcontentloaded' });
			await expect(
				a.page.getByText(
					'Pilihan suara perangkat ini tidak dapat dibaca. Pilih ulang untuk menyimpannya.'
				)
			).toBeVisible();
			await expect(sound).toBeEnabled();
			await expect(sound).not.toBeChecked();
			await sound.check();
			await expect
				.poll(() =>
					a.page.evaluate(async () => {
						const path = '/src/lib/utils/orderNotificationLocal.ts';
						const module = await import(/* @vite-ignore */ path);
						return module.readNotificationSound();
					})
				)
				.toBe(true);
			await expect(sound).toBeChecked();
		} finally {
			await a.context.close();
		}
	});

	test('Antrean atomic push receipt deduplicates, preserves newer unseen on old ack, and rejects wrong scope and origin', async ({
		browser,
		baseURL
	}) => {
		const a = await device(browser, baseURL);
		try {
			const proof = await a.page.evaluate(async () => {
				// Load the actual browser persistence boundary, not a Node/memory imitation.
				const path = '/src/lib/utils/orderNotificationLocal.ts';
				const module = await import(/* @vite-ignore */ path);
				const context = await module.readNotificationContext();
				const make = (sequence: number) => ({
					version: 1,
					type: 'order_created',
					branch: context.branch,
					user_id: context.user_id,
					device_id: context.device_id,
					sequence,
					event_id: `synthetic-${sequence}`,
					order_id: `synthetic-order-${sequence}`,
					origin_device_id: null,
					sound_enabled: true
				});
				const base = context.read_cursor + 1;
				const first = await module.consumeOrderNotificationPush(make(base));
				const duplicate = await module.consumeOrderNotificationPush(make(base));
				await module.consumeOrderNotificationPush(make(base + 1));
				await module.acknowledgeNotificationSeen(context.context_id, base);
				const remaining = await module.readNotificationContext();
				const wrong = await module.consumeOrderNotificationPush({
					...make(base + 2),
					branch: 'wrong-branch'
				});
				const own = await module.consumeOrderNotificationPush({
					...make(base + 3),
					origin_device_id: context.device_id
				});
				return {
					first: first.accepted,
					duplicate: duplicate.accepted,
					wrong: wrong.accepted,
					own: own.accepted,
					remaining: remaining.events.map((event: { sequence: number }) => event.sequence),
					read: remaining.read_cursor,
					originalRead: context.read_cursor,
					expected: base + 1
				};
			});
			expect(proof).toEqual({
				first: true,
				duplicate: false,
				wrong: false,
				own: false,
				remaining: [proof.expected],
				read: proof.originalRead,
				originalRead: proof.originalRead,
				expected: proof.expected
			});
		} finally {
			await a.context.close();
		}
	});

	test('Antrean hidden queue does not see an event, expiry clears it, and blocked audio readiness is honest', async ({
		browser,
		baseURL
	}) => {
		const a = await device(browser, baseURL),
			b = await device(browser, baseURL);
		const ids: string[] = [];
		try {
			await b.page.goto('/antrean', { waitUntil: 'domcontentloaded' });
			// Controlled background lifecycle: keep the actual page mounted while visibility is hidden.
			await b.page.evaluate(() => {
				Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
				document.dispatchEvent(new Event('visibilitychange'));
			});
			const order = await checkout(a.page, 'Pesanan saat antrean tersembunyi');
			ids.push(order.transactionId);
			await wake(b.page);
			await expect
				.poll(async () =>
					(await local(b.page))?.events.map((event: { order_id: string }) => event.order_id)
				)
				.toContain(order.orderId);
			const before = await local(b.page);
			await b.page.evaluate(() => {
				const raw = JSON.parse(localStorage.getItem('zatiaras_session')!);
				raw.expiresAt = 1;
				localStorage.setItem('zatiaras_session', JSON.stringify(raw));
				window.dispatchEvent(new Event('storage'));
			});
			await expect.poll(async () => (await local(b.page)) === null).toBe(true);
			expect(before.events[0].order_id).toBe(order.orderId);
			const blocked = await b.context.newPage();
			await blocked.addInitScript(() => {
				const NativeAudioContext = AudioContext;
				window.AudioContext = class extends NativeAudioContext {
					constructor(options?: AudioContextOptions) {
						super(options);
						void this.suspend();
					}
					resume() {
						return Promise.reject(new DOMException('Autoplay blocked', 'NotAllowedError'));
					}
				};
			});
			await blocked.goto('/pengaturan/antrean', { waitUntil: 'domcontentloaded' });
			await blocked.getByRole('button', { name: 'Tes suara', exact: true }).click();
			await expect(
				blocked.getByText('Suara belum siap. Tekan Tes suara untuk mengizinkan audio browser.', {
					exact: true
				})
			).toBeVisible();
		} finally {
			await cleanup(a.page, ids);
			await a.context.close();
			await b.context.close();
		}
	});

	test('Antrean own offline checkout replay uses persistent profile origin and only alerts another profile', async ({
		browser,
		baseURL
	}) => {
		const a = await device(browser, baseURL),
			b = await device(browser, baseURL);
		const ids: string[] = [];
		try {
			const identity = (await local(a.page)).device_id;
			await checkout(a.page, 'Notifikasi checkout offline', true);
			await a.context.setOffline(false);
			await a.page.evaluate(() => window.dispatchEvent(new Event('online')));
			await expect
				.poll(async () => {
					await wake(b.page);
					return (await local(b.page))?.events.map((event: { order_id: string }) => event.order_id);
				})
				.toHaveLength(1);
			const orderId = (await local(b.page)).events[0].order_id;
			await wake(a.page);
			expect((await local(a.page)).device_id).toBe(identity);
			expect((await local(a.page)).events).toEqual([]);
			const data = await a.page.evaluate(
				async () => (await (await fetch('/api/antrean?state=processing&limit=100')).json()).data
			);
			const rows = data.items.filter((row: { buku_kas_id: string }) => row.buku_kas_id === orderId);
			expect(rows).toHaveLength(1);
			ids.push(rows[0].transaction_id);
		} finally {
			await a.context.setOffline(false);
			await cleanup(a.page, ids);
			await a.context.close();
			await b.context.close();
		}
	});

	reloginTest(
		'Antrean relogin clears old user events while preserving profile identity and starts without historical noise',
		async ({ devices }) => {
			const { a, b, ids } = devices;
			let releaseValidation: (() => void) | undefined;
			try {
				const before = await local(b.page);
				const order = await checkout(a.page, 'Notifikasi sebelum ganti akun');
				ids.push(order.transactionId);
				await wake(b.page);
				await expect
					.poll(async () =>
						(await local(b.page))?.events.map((event: { order_id: string }) => event.order_id)
					)
					.toContain(order.orderId);
				const oldUsername = ownerUsernameForTest(test.info().title);
				const newUsername = oldUsername === 'pemilik-e2e-2' ? 'pemilik-e2e-1' : 'pemilik-e2e-2';
				// Hidrasi harus selesai sebelum menahan sesi; klik SSR tidak menjalankan handler logout.
				await gotoHydrated(b.page, '/pengaturan', 'h2:text-is("Pemilik Kios")');
				// Pemulihan banner dan aktivasi audio mengubah tinggi halaman; selesaikan setup sebelum race sesi.
				const notificationBanner = b.page.getByRole('complementary', {
					name: 'Notifikasi pesanan baru'
				});
				await expect(notificationBanner).toBeVisible();
				const activateAudio = notificationBanner.getByRole('button', {
					name: 'Aktifkan suara',
					exact: true
				});
				if (await activateAudio.isVisible()) {
					await activateAudio.press('Enter');
					await expect(activateAudio).toBeHidden();
				}
				const validationGate = new Promise<void>((resolve) => {
					releaseValidation = resolve;
				});
				let validationCaptured = false;
				await b.page.route('**/api/session', async (route) => {
					if (route.request().headers()['x-e2e-session-race'] !== 'held') {
						await route.continue();
						return;
					}
					const response = await route.fetch();
					expect((await response.json()).authenticated).toBe(true);
					validationCaptured = true;
					await validationGate;
					await route.fulfill({ response });
				});
				await b.page.evaluate(async () => {
					const path = '/src/lib/utils/authGuard.ts';
					const guard = await import(/* @vite-ignore */ path);
					const observed = window as typeof window & { staleAuthValidation: Promise<boolean> };
					const originalFetch = window.fetch;
					window.fetch = (input, init) =>
						originalFetch(input, {
							...init,
							headers: { ...init?.headers, 'X-E2E-Session-Race': 'held' }
						});
					observed.staleAuthValidation = guard.requireAuth();
					window.fetch = originalFetch;
				});
				await expect
					.poll(() => validationCaptured, {
						message: 'RequireAuth harus mengirim tagged validation sebelum simulasi logout',
						timeout: 10_000
					})
					.toBe(true);
				await b.page.getByRole('button', { name: 'Logout', exact: true }).click();
				const logoutDialog = b.page.getByRole('dialog', { name: 'Konfirmasi Logout' });
				await expect(logoutDialog).toBeVisible();
				await logoutDialog.getByRole('button', { name: 'Keluar', exact: true }).click();
				await expect(b.page).toHaveURL(/\/login$/);
				expect((await local(b.page)) === null).toBe(true);
				releaseValidation!();
				expect(
					await b.page.evaluate(
						async () =>
							await (window as typeof window & { staleAuthValidation: Promise<boolean> })
								.staleAuthValidation
					)
				).toBe(false);
				expect(await b.page.evaluate(() => localStorage.getItem('zatiaras_session') === null)).toBe(
					true
				);
				expect((await local(b.page)) === null).toBe(true);
				await login(b.page, 'samarinda', newUsername);
				const rebound = await local(b.page);
				expect(rebound.device_id).toBe(before.device_id);
				expect(rebound.device_token === before.device_token).toBe(true);
				expect(rebound.user_id).not.toBe(before.user_id);
				expect(rebound.context_id).not.toBe(before.context_id);
				expect(rebound.events).toEqual([]);
				await b.page.reload({ waitUntil: 'domcontentloaded' });
				await waitForNotificationSettings(b.page);
				expect((await local(b.page)).events).toEqual([]);
			} finally {
				releaseValidation?.();
			}
		}
	);

	test('Antrean notification banner closes by swipe up or close button without clearing unseen orders', async ({
		browser,
		baseURL
	}) => {
		const clients: Awaited<ReturnType<typeof device>>[] = [];
		try {
			for (let index = 0; index < 2; index++) clients.push(await device(browser, baseURL));
		} catch (error) {
			await Promise.allSettled(clients.map((client) => client.context.close()));
			throw error;
		}
		const [a, b] = clients;
		const ids: string[] = [];
		let primaryFailure: unknown;
		let hasFailure = false;
		try {
			const banner = b.page.getByRole('complementary', { name: 'Notifikasi pesanan baru' });
			const unseen = async () => (await local(b.page))?.events.length ?? 0;
			const pageHeight = () => b.page.evaluate(() => document.documentElement.scrollHeight);
			const heightBefore = await pageHeight();
			const first = await checkout(a.page, 'Banner geser pertama');
			ids.push(first.transactionId);
			await wake(b.page);
			await expect(banner).toBeVisible();
			// Banner melayang: tidak boleh mendorong halaman (pita putih di atas header).
			expect(await pageHeight()).toBe(heightBefore);
			// Menyeret dari teks (bukan tombol/link) lebih dari ambang geser ke atas.
			const title = banner.getByText('Pesanan baru masuk', { exact: true });
			const grip = await title.boundingBox();
			if (!grip) throw new Error('Judul banner tidak punya kotak layout');
			const x = grip.x + grip.width / 2;
			await b.page.mouse.move(x, grip.y + grip.height / 2);
			await b.page.mouse.down();
			await b.page.mouse.move(x, grip.y - 70, { steps: 8 });
			await b.page.mouse.up();
			await expect(banner).toHaveCount(0);
			// Menutup hanya menyembunyikan: pesanan tetap belum terlihat di perangkat ini.
			expect(await unseen()).toBeGreaterThan(0);

			const second = await checkout(a.page, 'Banner geser kedua');
			ids.push(second.transactionId);
			await wake(b.page);
			await expect(banner).toBeVisible();
			// Sisa jarak geser tidak boleh terbawa: banner baru harus utuh di dalam layar.
			await expect
				.poll(async () => (await banner.boundingBox())?.y ?? Number.NEGATIVE_INFINITY)
				.toBeGreaterThanOrEqual(0);

			await banner.getByRole('button', { name: 'Tutup notifikasi' }).click();
			await expect(banner).toHaveCount(0);
			expect(await unseen()).toBeGreaterThan(0);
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
}
