import { expect, test } from '@playwright/test';
import { gotoHydrated } from '../helpers';
import { mockSettingsSession } from './support';

export function registerPinLock() {
	test('cashier opens settings order history while the financial ledger remains PIN locked', async ({
		page
	}) => {
		await mockSettingsSession(page, 'kasir');
		await page.route('**/api/pengaturan?*', (route) =>
			route.fulfill({
				json: [
					{
						id: 'cashier-history-locks',
						pinConfigured: true,
						halaman_terkunci: ['pengaturan', 'catat', 'beranda']
					}
				]
			})
		);
		let ledgerReads = 0;
		let orderReads = 0;
		await page.route('**/api/buku-kas**', async (route) => {
			ledgerReads++;
			await route.fulfill({ status: 403, json: { message: 'PIN_REQUIRED' } });
		});
		await page.route('**/api/pos/history**', async (route) => {
			orderReads++;
			await route.fulfill({
				json: {
					data: [
						{
							id: 'order-history-1',
							transaction_id: 'order-1',
							nomor_harian: 7,
							waktu: '2026-10-20T04:00:00.000Z',
							deskripsi: 'Penjualan Jus Kasir',
							nama_pelanggan: 'Rina Riwayat',
							nominal: 25_000,
							tipe: 'in',
							sumber: 'pos',
							metode_bayar: 'tunai'
						}
					],
					nextCursor: null,
					hasMore: false
				}
			});
		});
		await gotoHydrated(page, '/pengaturan', 'h2:text-is("Kasir Kios")');
		await page.getByRole('link', { name: /Riwayat.*Hari Ini/ }).click();
		await expect(page.getByRole('button', { name: /Penjualan Jus Kasir/ })).toBeVisible();
		await expect(page.getByRole('dialog', { name: 'Akses Terkunci' })).toHaveCount(0);
		expect(orderReads).toBeGreaterThan(0);
		expect(ledgerReads).toBe(0);
		await page.getByRole('button', { name: '7 hari', exact: true }).click();
		await expect(
			page.getByRole('heading', { name: 'Riwayat Pesanan 7 Hari', exact: true })
		).toBeVisible();
		await expect(page.getByRole('button', { name: /Penjualan Jus Kasir/ })).toBeVisible();
		expect(ledgerReads).toBe(0);
		await page.goto('/pengaturan/printer');
		await expect(page.getByRole('dialog', { name: 'Akses Terkunci' })).toBeVisible();
	});

	test('cashier shares one PIN across pages and store actions for a fixed 60 seconds', async ({
		page
	}) => {
		await mockSettingsSession(page, 'kasir');
		let now = Date.parse('2026-10-20T04:00:00.000Z');
		let unlockExpiresAt = 0;
		let verifications = 0;
		let inFlight = 0;
		// Setiap muat dan navigasi memicu tepat satu GET verifikasi (dijaga tes "layout reads the PIN
		// status once …"), jadi tidak ada GET susulan yang perlu ditunggu lewat jeda tenang. Ubah state
		// server atau jam hanya setelah GET yang berjalan selesai, kalau tidak responsnya mengunci
		// halaman di tengah langkah tes.
		const settled = () => expect.poll(() => inFlight).toBe(0);
		await page.route('**/api/pengaturan?*', (route) =>
			route.fulfill({
				json: [
					{ pinConfigured: true, halaman_terkunci: ['beranda', 'laporan', 'catat', 'pengaturan'] }
				]
			})
		);
		await page.route('**/api/pin/verify', async (route) => {
			inFlight++;
			try {
				if (route.request().method() === 'POST') {
					verifications++;
					expect(route.request().postDataJSON().pin).toBe('2580');
					unlockExpiresAt = now + 60_000;
				}
				await route.fulfill({
					json: { ok: true, expiresAt: unlockExpiresAt > now ? unlockExpiresAt : 0 }
				});
			} finally {
				inFlight--;
			}
		});
		await gotoHydrated(page, '/', 'h2:text-is("Akses Terkunci")');
		const locked = page.getByRole('dialog', { name: 'Akses Terkunci', exact: true });
		await expect(locked).toBeVisible();
		await page.keyboard.type('2580');
		await expect(locked).toHaveCount(0);
		expect(verifications).toBe(1);
		await page.getByRole('button', { name: /Kios Tutup/ }).click();
		await expect(page.getByRole('dialog', { name: 'Verifikasi Aksi' })).toHaveCount(0);
		await expect(page.locator('#modal-kas-input')).toBeVisible();
		await page.keyboard.press('Escape');
		await expect(page.locator('#modal-kas-input')).toHaveCount(0);

		await page.getByRole('link', { name: 'Catat', exact: true }).click();
		await expect(page).toHaveURL(/\/catat$/);
		await expect(locked).toHaveCount(0);
		// Jam halaman dibekukan, tetapi timer kedaluwarsa tetap berjalan di waktu nyata. Sisa masa buka
		// harus cukup panjang selama tes; batas tepat 59,999 ms dan 60,000 ms diperiksa lewat hasPinAccess().
		now += 10_000;
		await page.clock.setFixedTime(now);
		await page.getByRole('link', { name: 'Beranda', exact: true }).click();
		await expect(page).toHaveURL(/\/$/);
		await expect(locked).toHaveCount(0);
		const restored = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === '/api/pin/verify' &&
				response.request().method() === 'GET'
		);
		await page.reload();
		await restored;
		// Respons status dapat selesai sebelum halaman terhidrasi dan metadata izin diterapkan.
		await expect(page.getByText('Samarinda', { exact: true }).first()).toBeVisible();
		const hasAccess = () =>
			page.evaluate(async () => {
				const modulePath = '/src/lib/services/pinAccessService.ts';
				const { hasPinAccess } = await import(/* @vite-ignore */ modulePath);
				return hasPinAccess();
			});
		await expect.poll(hasAccess).toBe(true);
		await expect(locked).toHaveCount(0);
		expect(verifications).toBe(1);
		expect(unlockExpiresAt).toBe(now + 50_000);
		await settled();

		now += 49_999;
		await page.clock.setFixedTime(now);
		expect(await hasAccess()).toBe(true);
		now++;
		await page.clock.setFixedTime(now);
		expect(await hasAccess()).toBe(false);
		await page.getByRole('button', { name: /Kios Tutup/ }).click();
		await expect(page.getByRole('dialog', { name: 'Verifikasi Aksi', exact: true })).toBeVisible();
		await page.keyboard.type('2580');
		await expect(page.locator('#modal-kas-input')).toBeVisible();
		expect(verifications).toBe(2);
		await page.keyboard.press('Escape');
		await page.getByRole('link', { name: 'Catat', exact: true }).click();
		await expect(page).toHaveURL(/\/catat$/);
		await expect(locked).toHaveCount(0);

		// Pencabutan server (misalnya pemilik mengganti PIN) berlaku saat status dibaca ulang.
		unlockExpiresAt = 0;
		// Muat ulang, bukan klik tautan: transisi halaman dan GET status yang terlambat membuat klik
		// tidak menentu, sedangkan muat ulang selalu membaca ulang status dari server.
		await page.reload();
		await expect(locked).toBeVisible();
	});

	test('the shift modal waits for the latest status when a dashboard refresh overlaps', async ({
		page
	}) => {
		await mockSettingsSession(page);
		await page.route('**/api/sesi-toko?control=1*', (route) =>
			route.fulfill({ json: { source: 'd1' } })
		);
		await page.goto('/');
		const open = page.getByRole('button', { name: /Kios Tutup/ });
		await expect(open).toBeVisible();
		let reads = 0;
		const actionStarted = Promise.withResolvers<void>();
		const releaseAction = Promise.withResolvers<void>();
		await page.route('**/api/sesi-toko?*is_active=true*', async (route) => {
			if (++reads === 1) {
				actionStarted.resolve();
				await releaseAction.promise;
			}
			await route.fulfill({ json: [] });
		});
		try {
			await open.click();
			await actionStarted.promise;
			const refreshed = page.waitForResponse(
				(response) =>
					new URL(response.url()).pathname === '/api/sesi-toko' &&
					new URL(response.url()).searchParams.get('is_active') === 'true'
			);
			await page.evaluate(async () => {
				const busPath = '/src/lib/utils/refreshBus.ts';
				const { refreshBus } = await import(/* @vite-ignore */ busPath);
				refreshBus.emit('dashboard');
			});
			await refreshed;
			expect(reads).toBe(2);
		} finally {
			releaseAction.resolve();
		}
		await expect(page.locator('#modal-kas-input')).toBeVisible();
	});

	test('cashier unlocks with a correct PIN when the device clock runs ahead of the server', async ({
		page
	}) => {
		await mockSettingsSession(page, 'kasir');
		await page.route('**/api/pengaturan?*', (route) =>
			route.fulfill({
				json: [
					{ pinConfigured: true, halaman_terkunci: ['beranda', 'laporan', 'catat', 'pengaturan'] }
				]
			})
		);
		// The page clock is fixed at 04:00:00Z. The server clock is two minutes behind, so its
		// wall-clock expiresAt is already in the past here; only expiresInMs is skew-free.
		let unlocked = false;
		await page.route('**/api/pin/verify', async (route) => {
			if (route.request().method() === 'POST') unlocked = true;
			await route.fulfill({
				json: unlocked
					? { ok: true, expiresAt: Date.parse('2026-10-20T03:59:00.000Z'), expiresInMs: 60_000 }
					: { ok: true, expiresAt: 0, expiresInMs: 0 }
			});
		});
		await gotoHydrated(page, '/', 'h2:text-is("Akses Terkunci")');
		const locked = page.getByRole('dialog', { name: 'Akses Terkunci', exact: true });
		await expect(locked).toBeVisible();
		await page.keyboard.type('2580');
		await expect(locked).toHaveCount(0);
		await expect
			.poll(() =>
				page.evaluate(async () => {
					const modulePath = '/src/lib/services/pinAccessService.ts';
					const { hasPinAccess } = await import(/* @vite-ignore */ modulePath);
					return hasPinAccess();
				})
			)
			.toBe(true);
	});

	test('layout reads the PIN status once per page load and once per navigation', async ({
		page
	}) => {
		await mockSettingsSession(page, 'kasir');
		await page.route('**/api/pengaturan?*', (route) =>
			route.fulfill({
				json: [
					{ pinConfigured: true, halaman_terkunci: ['beranda', 'laporan', 'catat', 'pengaturan'] }
				]
			})
		);
		let reads = 0;
		await page.route('**/api/pin/verify', (route) => {
			reads++;
			// Page clock is fixed at 04:00:00Z, so the unlock stays valid for the whole test.
			return route.fulfill({
				json: { ok: true, expiresAt: Date.parse('2026-10-20T04:30:00.000Z') }
			});
		});
		await gotoHydrated(page, '/', 'text=Samarinda');
		await expect.poll(() => reads).toBe(1);
		await page.getByRole('link', { name: 'Catat', exact: true }).click();
		await expect(page).toHaveURL(/\/catat$/);
		await expect.poll(() => reads).toBe(2);
		// Absence has no event to wait for. The duplicate read used to follow a load by about 150 ms,
		// well inside the 500 ms quiet period that networkidle waits for.
		await page.waitForLoadState('networkidle');
		expect(reads).toBe(2);
		await expect(page.getByRole('dialog', { name: 'Akses Terkunci', exact: true })).toHaveCount(0);
	});

	test('cashier is locked again when the 60 second unlock lapses without any navigation', async ({
		page
	}) => {
		const verifiedAt = Date.parse('2026-10-20T04:00:00.000Z');
		await page.clock.install({ time: verifiedAt - 60_000 });
		await mockSettingsSession(page, 'kasir', 'manual');
		await page.route('**/api/pengaturan?*', (route) =>
			route.fulfill({
				json: [
					{ pinConfigured: true, halaman_terkunci: ['beranda', 'laporan', 'catat', 'pengaturan'] }
				]
			})
		);
		let unlocked = false;
		await page.route('**/api/pin/verify', async (route) => {
			if (route.request().method() === 'POST') unlocked = true;
			await route.fulfill({
				json: unlocked
					? { ok: true, expiresAt: Date.parse('2026-10-20T04:01:00.000Z'), expiresInMs: 60_000 }
					: { ok: true, expiresAt: 0, expiresInMs: 0 }
			});
		});
		await gotoHydrated(page, '/', 'h2:text-is("Akses Terkunci")');
		const locked = page.getByRole('dialog', { name: 'Akses Terkunci', exact: true });
		await expect(locked).toBeVisible();
		// Network and dialog transitions must not consume the interval asserted below.
		await page.clock.pauseAt(verifiedAt);
		await page.keyboard.type('2580');
		await expect
			.poll(() =>
				page.evaluate(async () => {
					const modulePath = '/src/lib/stores/securitySettings.svelte.ts';
					const { pinAccess } = await import(/* @vite-ignore */ modulePath);
					return pinAccess.value?.expiresAt;
				})
			)
			.toBe(verifiedAt + 60_000);
		await page.clock.runFor(250);
		await expect(locked).toHaveCount(0);
		await page.clock.runFor(58_750);
		expect(await page.evaluate(() => Date.now())).toBe(verifiedAt + 59_000);
		await expect(locked).toHaveCount(0);
		await page.clock.runFor(1_001);
		expect(await page.evaluate(() => Date.now())).toBe(verifiedAt + 60_001);
		await expect(locked).toBeVisible();
	});

	test('cashier sees the PIN screen when the server rejects a lapsed unlock', async ({ page }) => {
		await mockSettingsSession(page, 'kasir');
		await page.route('**/api/pengaturan?*', (route) =>
			route.fulfill({ json: [{ pinConfigured: true, halaman_terkunci: ['beranda'] }] })
		);
		// The client still believes the unlock is open until the server rejects a read.
		let revoked = false;
		await page.route('**/api/pin/verify', (route) =>
			route.fulfill({
				json: revoked
					? { ok: true, expiresAt: 0, expiresInMs: 0 }
					: { ok: true, expiresAt: Date.parse('2026-10-20T04:01:00.000Z'), expiresInMs: 60_000 }
			})
		);
		await page.route('**/api/dashboard/stats**', async (route) => {
			revoked = true;
			await route.fulfill({ status: 403, json: { message: 'PIN_REQUIRED' } });
		});
		await page.goto('/');
		await expect(page.getByRole('dialog', { name: 'Akses Terkunci', exact: true })).toBeVisible();
		await expect(page.getByText('Gagal memuat data dashboard', { exact: true })).toHaveCount(0);
	});

	test('cashier rejects malformed PIN status and clears access on branch change and logout', async ({
		page
	}) => {
		await mockSettingsSession(page, 'kasir');
		await page.route('**/api/pengaturan?*', (route) =>
			route.fulfill({ json: [{ pinConfigured: true, halaman_terkunci: ['catat', 'pengaturan'] }] })
		);
		let mode: 'invalid' | 'unavailable' | 'verified' = 'invalid';
		await page.route('**/api/pin/verify', async (route) => {
			if (mode === 'unavailable') {
				await route.abort('failed');
				return;
			}
			await route.fulfill({
				json:
					mode === 'verified'
						? { ok: true, expiresAt: Date.parse('2026-10-20T04:01:00.000Z') }
						: { ok: true, expiresAt: 'invalid' }
			});
		});
		await page.goto('/catat');
		const locked = page.getByRole('dialog', { name: 'Akses Terkunci', exact: true });
		await expect(locked).toBeVisible();
		await page.keyboard.type('2580');
		await expect(locked.getByText('Verifikasi PIN gagal', { exact: true })).toBeVisible();
		mode = 'unavailable';
		await page.reload();
		await expect(locked).toBeVisible();
		mode = 'verified';
		await page.keyboard.type('2580');
		await expect(locked).toHaveCount(0);
		await page.evaluate(async () => {
			const modulePath = '/src/lib/stores/selectedBranch.svelte.ts';
			const { selectedBranch } = await import(/* @vite-ignore */ modulePath);
			selectedBranch.value = 'berau';
		});
		await expect(locked).toBeVisible();
		mode = 'invalid';
		const loggedOut = await page.evaluate(async () => {
			const authPath = '/src/lib/auth/auth.ts';
			const accessPath = '/src/lib/stores/securitySettings.svelte.ts';
			const { auth } = await import(/* @vite-ignore */ authPath);
			const { pinAccess } = await import(/* @vite-ignore */ accessPath);
			await auth.logout();
			return { access: pinAccess.value, request: pinAccess.request };
		});
		expect(loggedOut).toEqual({ access: null, request: null });
	});

	test('cashier ignores late PIN responses after verification or a session change', async ({
		page
	}) => {
		await mockSettingsSession(page, 'kasir');
		await page.route('**/api/pengaturan?*', (route) =>
			route.fulfill({ json: [{ pinConfigured: true, halaman_terkunci: ['catat'] }] })
		);
		let releaseStatus!: () => void;
		const statusGate = new Promise<void>((resolve) => {
			releaseStatus = resolve;
		});
		let releaseVerification!: () => void;
		const verificationGate = new Promise<void>((resolve) => {
			releaseVerification = resolve;
		});
		let firstStatus = true;
		let unlockExpiresAt = 0;
		let holdVerification = false;
		let verifying = false;
		await page.route('**/api/pin/verify', async (route) => {
			if (route.request().method() === 'GET') {
				const expiresAt = unlockExpiresAt;
				if (firstStatus) {
					firstStatus = false;
					await statusGate;
				}
				await route.fulfill({ json: { ok: true, expiresAt } });
				return;
			}
			if (holdVerification) {
				verifying = true;
				await verificationGate;
			}
			unlockExpiresAt = Date.parse('2026-10-20T04:01:00.000Z');
			await route.fulfill({ json: { ok: true, expiresAt: unlockExpiresAt } });
		});
		await page.goto('/catat');
		const locked = page.getByRole('dialog', { name: 'Akses Terkunci', exact: true });
		await expect(locked).toBeVisible();
		await page.keyboard.type('2580');
		await expect(locked).toHaveCount(0);
		const lateStatus = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === '/api/pin/verify' &&
				response.request().method() === 'GET'
		);
		releaseStatus();
		await lateStatus;
		await expect(locked).toHaveCount(0);

		holdVerification = true;
		unlockExpiresAt = 0;
		await page.reload();
		await expect(locked).toBeVisible();
		await page.keyboard.type('2580');
		await expect.poll(() => verifying).toBe(true);
		await page.evaluate(async () => {
			const modulePath = '/src/lib/stores/userRole.svelte.ts';
			const { setUserRole } = await import(/* @vite-ignore */ modulePath);
			setUserRole('kasir', { id: 'replacement-user', username: 'kasir-baru', branch: 'samarinda' });
		});
		releaseVerification();
		await expect(
			locked.getByText('Sesi kasir berubah. Masukkan PIN kembali', { exact: true })
		).toBeVisible();
		await expect(locked).toBeVisible();
	});
}
