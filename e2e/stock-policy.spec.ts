import { test, expect, type Page } from '@playwright/test';
import { gotoHydrated } from './helpers';

declare global {
	interface Window {
		__dialogOpacitySamples: number[];
	}
}

type PolicyMode = 'tracked' | 'ignored';

const draftJob = {
	id: 'job-1',
	status: 'draft',
	expected_policy_revision: 1,
	items: [{ entity_type: 'bahan', entity_id: 'b-gula', counted_quantity: null }]
};

async function mockOwnerSession(page: Page) {
	await page.addInitScript(() => {
		localStorage.setItem('selectedBranch', 'samarinda');
		localStorage.setItem(
			'zatiaras_session',
			JSON.stringify({
				isAuthenticated: true,
				user: { id: 'u', username: 'owner', role: 'pemilik', branch: 'samarinda' },
				expiresAt: Date.now() + 3600000
			})
		);
	});
	await page.route('**/api/**', async (route) => {
		const path = new URL(route.request().url()).pathname;
		if (path === '/api/session') {
			await route.fulfill({
				json: {
					success: true,
					authenticated: true,
					user: { id: 'u', username: 'owner', role: 'pemilik' },
					expiresAt: Date.now() + 3600000
				}
			});
			return;
		}
		if (path === '/api/csrf') {
			await route.fulfill({ json: { success: true, token: 'test-token' } });
			return;
		}
		await route.fulfill({ json: [] });
	});
}

function mockStockPolicy(
	page: Page,
	state: { mode: PolicyMode; revision: number },
	onPut?: (body: Record<string, unknown>) => void
) {
	return page.route('**/api/pengaturan/stok', async (route) => {
		if (route.request().method() === 'PUT') {
			const body = route.request().postDataJSON() as {
				expected_revision: number;
				mode: PolicyMode;
			} & Record<string, unknown>;
			onPut?.(body);
			state.mode = body.mode;
			state.revision += 1;
			await route.fulfill({
				json: {
					ok: true,
					data: {
						mode: state.mode,
						revision: state.revision,
						disabled_at: state.mode === 'ignored' ? new Date().toISOString() : null,
						reconciled_at: null,
						updated_at: new Date().toISOString()
					}
				}
			});
			return;
		}
		await route.fulfill({
			json: {
				ok: true,
				data: {
					can_manage_policy: true,
					mode: state.mode,
					revision: state.revision,
					disabled_at: null,
					reconciled_at: null,
					updated_at: new Date().toISOString()
				}
			}
		});
	});
}

test.describe('Stock Monitoring Toggle', () => {
	test('tracked mode shows Aktif and an enabled toggle', async ({ page }) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'tracked', revision: 0 });
		await gotoHydrated(page, '/pengaturan/pemilik/stok', 'text=Monitoring Stok');
		await expect(page.getByText('Aktif', { exact: true }).first()).toBeVisible();
		const toggle = page.getByRole('switch', { name: 'Nonaktifkan monitoring stok' });
		await expect(toggle).toBeVisible();
		await expect(toggle).toBeEnabled();
		await expect(toggle).toHaveAttribute('aria-checked', 'true');
	});

	test('toggle opens a modal dialog that Escape closes', async ({ page }) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'tracked', revision: 0 });
		await gotoHydrated(page, '/pengaturan/pemilik/stok', 'text=Monitoring Stok');
		await page.getByRole('switch', { name: 'Nonaktifkan monitoring stok' }).click();
		const dialog = page.getByRole('dialog');
		await expect(dialog).toBeVisible();
		await expect(dialog.getByText('Nonaktifkan monitoring stok?')).toBeVisible();
		await page.keyboard.press('Escape');
		await expect(dialog).toBeHidden();
	});

	test('confirm disable calls PUT and shows Nonaktif with reconciliation entry', async ({
		page
	}) => {
		await mockOwnerSession(page);
		let putBody: Record<string, unknown> | null = null;
		await mockStockPolicy(page, { mode: 'tracked', revision: 3 }, (body) => {
			putBody = body;
		});
		await gotoHydrated(page, '/pengaturan/pemilik/stok', 'text=Monitoring Stok');
		await page.getByRole('switch', { name: 'Nonaktifkan monitoring stok' }).click();
		await page.getByRole('button', { name: 'Ya, nonaktifkan', exact: true }).click();
		await expect(page.getByText('Nonaktif', { exact: true }).first()).toBeVisible({
			timeout: 10000
		});
		expect(putBody).toMatchObject({ mode: 'ignored', expected_revision: 3 });
		await expect(
			page.getByRole('switch', { name: 'Aktifkan kembali monitoring stok' })
		).toBeVisible();
	});

	test('enable toggle opens a confirmation modal first', async ({ page }) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'ignored', revision: 1 });
		await gotoHydrated(page, '/pengaturan/pemilik/stok', 'text=Monitoring Stok');
		await expect(page.getByText('Nonaktif', { exact: true }).first()).toBeVisible();
		await page.getByRole('switch', { name: 'Aktifkan kembali monitoring stok' }).click();
		const dialog = page.getByRole('dialog');
		await expect(dialog).toBeVisible();
		await expect(dialog.getByText('Aktifkan kembali monitoring stok?')).toBeVisible();
		await page.keyboard.press('Escape');
		await expect(dialog).toBeHidden();
	});

	test('empty inventory can finalize and enable monitoring', async ({ page }) => {
		await mockOwnerSession(page);
		const policy = { mode: 'ignored' as PolicyMode, revision: 1 };
		await mockStockPolicy(page, policy);
		await page.route('**/api/pengaturan/stok/reconciliation/active', (route) =>
			route.fulfill({ json: { ok: true, data: { job: null } } })
		);
		await page.route('**/api/pengaturan/stok/reconciliation', (route) =>
			route.fulfill({
				json: {
					ok: true,
					data: { ...draftJob, status: 'ready', items: [] }
				}
			})
		);
		let finalizations = 0;
		await page.route('**/api/pengaturan/stok/reconciliation/job-1/finalize', (route) => {
			finalizations++;
			policy.mode = 'tracked';
			policy.revision++;
			return route.fulfill({
				json: { ok: true, data: { ...draftJob, status: 'applied', items: [] } }
			});
		});
		await gotoHydrated(page, '/pengaturan/pemilik/stok', 'text=Monitoring Stok');
		await page.getByRole('switch', { name: 'Aktifkan kembali monitoring stok' }).click();
		await page.getByRole('button', { name: 'Ya, mulai rekonsiliasi' }).click();
		const dialog = page.getByRole('dialog', { name: 'Hitung fisik stok' });
		await expect(dialog.getByText('0/0', { exact: true })).toBeVisible();
		await expect(
			dialog.getByText('Tidak ada stok untuk dihitung. Finalisasi untuk mengaktifkan monitoring.')
		).toBeVisible();
		await expect(dialog.getByRole('button', { name: 'Finalisasi & aktifkan' })).toBeEnabled();
		await dialog.getByRole('button', { name: 'Finalisasi & aktifkan' }).click();
		await expect(page.getByText('Aktif', { exact: true }).first()).toBeVisible();
		expect(finalizations).toBe(1);
	});

	test('checkout setting stays readable on a narrow screen and explains the server check', async ({
		page
	}) => {
		await page.setViewportSize({ width: 320, height: 740 });
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'tracked', revision: 0 });
		await gotoHydrated(page, '/pengaturan/pemilik/stok', 'text=Monitoring Stok');
		const title = page.getByRole('heading', { name: 'Cek Stok Sebelum Bayar' });
		const off = page.getByRole('switch', { name: 'Aktifkan cek stok sebelum bayar' });
		await expect(title).toBeVisible();
		await expect(off).toHaveAccessibleDescription(
			/server tetap menolak transaksi bila stok tidak cukup/i
		);
		const [headingBox, switchBox] = await Promise.all([title.boundingBox(), off.boundingBox()]);
		expect(headingBox && switchBox && headingBox.x + headingBox.width < switchBox.x).toBeTruthy();
		expect(switchBox && switchBox.x + switchBox.width <= 320).toBeTruthy();
		await expect(page.getByText(/Cek awal (aktif|mati)/)).toHaveCount(0);
		await expect(
			page.getByText(/server tetap menolak transaksi bila stok tidak cukup/i)
		).toBeVisible();
		await expect(page.getByRole('switch', { name: 'Nonaktifkan monitoring stok' })).toBeEnabled();
		await page.getByRole('switch', { name: 'Aktifkan cek stok sebelum bayar' }).click();
		await expect(
			page.getByRole('switch', { name: 'Matikan cek stok sebelum bayar' })
		).toHaveAttribute('aria-checked', 'true');
		await expect(
			page.getByText(/POS memeriksa stok sebelum bayar; server tetap menolak/i)
		).toBeVisible();
	});

	test('enable confirmation dialog animates in instead of appearing instantly', async ({
		page
	}) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'ignored', revision: 1 });
		await gotoHydrated(page, '/pengaturan/pemilik/stok', 'text=Monitoring Stok');
		await page.evaluate(() => {
			window.__dialogOpacitySamples = [];
			new MutationObserver(() => {
				const dialog = document.querySelector('[role="dialog"]');
				if (dialog) {
					window.__dialogOpacitySamples.push(parseFloat(getComputedStyle(dialog).opacity));
				}
			}).observe(document.body, { childList: true, subtree: true });
		});
		await page.getByRole('switch', { name: 'Aktifkan kembali monitoring stok' }).click();
		const dialog = page.getByRole('dialog', { name: 'Aktifkan kembali monitoring stok?' });
		await expect(dialog).toBeVisible();
		const samples = await page.evaluate(() => window.__dialogOpacitySamples);
		expect(samples.length).toBeGreaterThan(0);
		expect(Math.min(...samples)).toBeLessThan(1);
	});

	test('reconciliation opens in a modal with counted progress', async ({ page }) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'ignored', revision: 1 });
		await page.route('**/api/pengaturan/stok/reconciliation/active', async (route) => {
			await route.fulfill({
				json: {
					ok: true,
					data: {
						job: {
							id: 'job-1',
							cabang_id: 'samarinda',
							expected_policy_revision: 1,
							status: 'draft',
							inventory_fingerprint: 'fp',
							created_by: 'owner',
							created_at: new Date().toISOString(),
							finalized_at: null,
							items: [
								{
									job_id: 'job-1',
									cabang_id: 'samarinda',
									entity_type: 'bahan',
									entity_id: 'b-gula',
									counted_quantity: null
								},
								{
									job_id: 'job-1',
									cabang_id: 'samarinda',
									entity_type: 'produk',
									entity_id: 'p-teh',
									counted_quantity: null
								}
							]
						}
					}
				}
			});
		});
		await gotoHydrated(page, '/pengaturan/pemilik/stok', 'text=Monitoring Stok');
		await page.getByRole('switch', { name: 'Aktifkan kembali monitoring stok' }).click();
		await page.getByRole('button', { name: 'Ya, mulai rekonsiliasi', exact: true }).click();
		const dialog = page.getByRole('dialog', { name: 'Hitung fisik stok' });
		await expect(dialog).toBeVisible();
		await expect(dialog.locator('#recon-title')).toBeVisible();
		await expect(dialog.getByText('0/2', { exact: true })).toBeVisible();
		await expect(dialog.getByLabel('Cari item rekonsiliasi')).toBeVisible();
		await expect(dialog.getByText('Bahan baku • 1')).toBeVisible();
		await expect(dialog.getByText('Produk • 1')).toBeVisible();
		await expect(dialog.getByRole('button', { name: 'Semua' })).toBeVisible();
		await expect(dialog.getByRole('button', { name: 'Bahan baku' })).toBeVisible();
		await expect(dialog.getByRole('button', { name: 'Simpan progres' })).toBeVisible();
	});

	// Input number menyimpan angka; simpan dulu melempar
	// "trim is not a function" sehingga hitungan ketik manual tak pernah tersimpan.
	test('typed reconciliation count saves through PUT', async ({ page }) => {
		const pageErrors: string[] = [];
		page.on('pageerror', (error) => pageErrors.push(error.message));
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'ignored', revision: 1 });
		const job = {
			id: 'job-1',
			cabang_id: 'samarinda',
			expected_policy_revision: 1,
			status: 'draft',
			inventory_fingerprint: 'fp',
			created_by: 'owner',
			created_at: new Date().toISOString(),
			finalized_at: null,
			items: [
				{
					job_id: 'job-1',
					cabang_id: 'samarinda',
					entity_type: 'bahan',
					entity_id: 'b-gula',
					counted_quantity: null
				}
			]
		};
		await page.route('**/api/pengaturan/stok/reconciliation/active', async (route) => {
			await route.fulfill({ json: { ok: true, data: { job } } });
		});
		const saved: unknown[] = [];
		await page.route('**/api/pengaturan/stok/reconciliation/job-1/items', async (route) => {
			saved.push(route.request().postDataJSON());
			await route.fulfill({
				json: {
					ok: true,
					data: {
						...job,
						status: 'ready',
						items: job.items.map((item) => ({ ...item, counted_quantity: 750 }))
					}
				}
			});
		});
		await gotoHydrated(page, '/pengaturan/pemilik/stok', 'text=Monitoring Stok');
		await page.getByRole('switch', { name: 'Aktifkan kembali monitoring stok' }).click();
		await page.getByRole('button', { name: 'Ya, mulai rekonsiliasi', exact: true }).click();
		const dialog = page.getByRole('dialog', { name: 'Hitung fisik stok' });
		await dialog.locator('input[type="number"]').first().fill('750');
		const acknowledged = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname.endsWith('/reconciliation/job-1/items') &&
				response.request().method() === 'PUT'
		);
		await dialog.getByRole('button', { name: 'Simpan progres' }).click();
		expect((await acknowledged).status()).toBe(200);
		await expect.poll(() => saved.length).toBe(1);
		expect(saved[0]).toMatchObject({
			branch: 'samarinda',
			items: [{ entity_type: 'bahan', entity_id: 'b-gula', counted_quantity: 750 }]
		});
		await expect(dialog.getByText(/is not a function/)).toHaveCount(0);
		await expect(dialog.getByRole('button', { name: 'Simpan progres' })).toBeEnabled();
		await expect(dialog.locator('input[type="number"]').first()).toHaveAttribute(
			'placeholder',
			'750'
		);
		await expect(dialog.locator('input[type="number"]').first()).toHaveValue('');
		expect(pageErrors).toEqual([]);
	});

	test('reconciliation displays multiple ingredient categories without crashing', async ({
		page
	}) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'ignored', revision: 1 });
		const pageErrors: string[] = [];
		page.on('pageerror', (error) => pageErrors.push(error.message));
		await page.route('**/api/bahan?*', (route) =>
			route.fulfill({
				json: [
					{ id: 'b-gula', nama: 'Gula', kategori: 'Bahan kering' },
					{ id: 'b-susu', nama: 'Susu', kategori: 'Bahan cair' }
				]
			})
		);
		await page.route('**/api/pengaturan/stok/reconciliation/active', (route) =>
			route.fulfill({
				json: {
					ok: true,
					data: {
						job: {
							...draftJob,
							items: [
								...draftJob.items,
								{ entity_type: 'bahan', entity_id: 'b-susu', counted_quantity: null }
							]
						}
					}
				}
			})
		);
		await gotoHydrated(page, '/pengaturan/pemilik/stok', 'text=Monitoring Stok');
		await page.getByRole('switch', { name: 'Aktifkan kembali monitoring stok' }).click();
		await page.getByRole('button', { name: 'Ya, mulai rekonsiliasi' }).click();
		const dialog = page.getByRole('dialog', { name: 'Hitung fisik stok' });
		await expect(dialog.getByText('Bahan cair • 1')).toBeVisible();
		await expect(dialog.getByText('Bahan kering • 1')).toBeVisible();
		expect(pageErrors).toEqual([]);
	});

	test('reconciliation footer stays inside modal below scrolling items on mobile', async ({
		page
	}) => {
		await page.setViewportSize({ width: 390, height: 640 });
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'ignored', revision: 1 });
		await page.route('**/api/pengaturan/stok/reconciliation/active', (route) =>
			route.fulfill({
				json: {
					ok: true,
					data: {
						job: {
							...draftJob,
							items: Array.from({ length: 30 }, (_, index) => ({
								entity_type: 'bahan',
								entity_id: `b-${index}`,
								counted_quantity: null
							}))
						}
					}
				}
			})
		);
		await gotoHydrated(page, '/pengaturan/pemilik/stok', 'text=Monitoring Stok');
		await page.getByRole('switch', { name: 'Aktifkan kembali monitoring stok' }).click();
		await page.getByRole('button', { name: 'Ya, mulai rekonsiliasi' }).click();
		const dialog = page.getByRole('dialog', { name: 'Hitung fisik stok' });
		const scroll = dialog.locator('.overflow-y-auto');
		const actions = dialog.getByRole('button', { name: 'Simpan progres' }).locator('..');
		const [dialogBox, scrollBox, actionsBox] = await Promise.all([
			dialog.boundingBox(),
			scroll.boundingBox(),
			actions.boundingBox()
		]);
		if (!dialogBox || !scrollBox || !actionsBox) throw new Error('Modal stok tidak terlihat');
		expect(actionsBox.y).toBeGreaterThanOrEqual(scrollBox.y + scrollBox.height - 1);
		expect(actionsBox.y + actionsBox.height).toBeLessThanOrEqual(
			dialogBox.y + dialogBox.height + 1
		);
		const saveBox = await dialog.getByRole('button', { name: 'Simpan progres' }).boundingBox();
		const finalizeBox = await dialog
			.getByRole('button', { name: 'Finalisasi & aktifkan' })
			.boundingBox();
		expect(saveBox?.height).toBeGreaterThanOrEqual(44);
		expect(finalizeBox?.height).toBeGreaterThanOrEqual(44);
		await scroll.evaluate((element) => (element.scrollTop = element.scrollHeight));
		const lastInput = await dialog.locator('#recon-bahan-b-29').boundingBox();
		if (!lastInput) throw new Error('Item terakhir tidak terlihat');
		expect(lastInput.y + lastInput.height).toBeLessThanOrEqual(actionsBox.y + 1);
	});

	test('new reconciliation opens count modal without waiting for catalog metadata', async ({
		page
	}) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'ignored', revision: 1 });
		await page.route('**/api/pengaturan/stok/reconciliation/active', (route) =>
			route.fulfill({ json: { ok: true, data: { job: null } } })
		);
		let creates = 0;
		await page.route('**/api/pengaturan/stok/reconciliation', (route) => {
			creates++;
			return route.fulfill({ json: { ok: true, data: draftJob } });
		});
		let releaseIngredients!: () => void;
		const ingredientsPending = new Promise<void>((resolve) => {
			releaseIngredients = resolve;
		});
		try {
			await gotoHydrated(page, '/pengaturan/pemilik/stok', 'text=Monitoring Stok');
			let metadataRequests = 0;
			await page.route('**/api/bahan?*', async (route) => {
				metadataRequests++;
				await ingredientsPending;
				await route.fulfill({ json: [] });
			});
			await page.getByRole('switch', { name: 'Aktifkan kembali monitoring stok' }).click();
			await page.getByRole('button', { name: 'Ya, mulai rekonsiliasi' }).click();
			await expect.poll(() => metadataRequests).toBeGreaterThan(0);
			await expect(
				page.getByRole('dialog', { name: 'Aktifkan kembali monitoring stok?' })
			).toBeHidden();
			await expect(page.getByRole('dialog', { name: 'Hitung fisik stok' })).toBeVisible();
			expect(creates).toBe(1);
		} finally {
			releaseIngredients();
		}
	});

	test('existing draft opens after create conflict when initial lookup misses it', async ({
		page
	}) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'ignored', revision: 1 });
		let lookups = 0;
		let creates = 0;
		let lookupsAfterCreate = 0;
		await page.route('**/api/pengaturan/stok/reconciliation/active', (route) => {
			lookups++;
			if (creates > 0) lookupsAfterCreate++;
			return route.fulfill({ json: { ok: true, data: { job: creates === 0 ? null : draftJob } } });
		});
		await page.route('**/api/pengaturan/stok/reconciliation', (route) => {
			creates++;
			return route.fulfill({ status: 409, json: { message: 'Rekonsiliasi sudah ada' } });
		});
		await gotoHydrated(page, '/pengaturan/pemilik/stok', 'text=Monitoring Stok');
		await page.getByRole('switch', { name: 'Aktifkan kembali monitoring stok' }).click();
		await page.getByRole('button', { name: 'Ya, mulai rekonsiliasi' }).click();
		await expect(
			page.getByRole('dialog', { name: 'Aktifkan kembali monitoring stok?' })
		).toBeHidden();
		await expect(page.getByRole('dialog', { name: 'Hitung fisik stok' })).toBeVisible();
		expect(creates).toBe(1);
		expect(lookups).toBeGreaterThanOrEqual(2);
		expect(lookupsAfterCreate).toBe(1);
	});

	test('create conflict without an active draft keeps confirmation and shows error', async ({
		page
	}) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'ignored', revision: 1 });
		await page.route('**/api/pengaturan/stok/reconciliation/active', (route) =>
			route.fulfill({ json: { ok: true, data: { job: null } } })
		);
		await page.route('**/api/pengaturan/stok/reconciliation', (route) =>
			route.fulfill({ status: 409, json: { message: 'Inventaris berubah; muat ulang' } })
		);
		await gotoHydrated(page, '/pengaturan/pemilik/stok', 'text=Monitoring Stok');
		await page.getByRole('switch', { name: 'Aktifkan kembali monitoring stok' }).click();
		await page.getByRole('button', { name: 'Ya, mulai rekonsiliasi' }).click();
		const dialog = page.getByRole('dialog', { name: 'Aktifkan kembali monitoring stok?' });
		await expect(dialog.getByText('Inventaris berubah; muat ulang')).toBeVisible();
		await expect(dialog.getByRole('button', { name: 'Ya, mulai rekonsiliasi' })).toBeEnabled();
		await expect(page.getByRole('dialog', { name: 'Hitung fisik stok' })).toHaveCount(0);
	});

	test('ignored mode keeps Kasir centered while replacing Stok in bottom navigation', async ({
		page
	}) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'ignored', revision: 1 });
		await page.setViewportSize({ width: 390, height: 844 });
		await gotoHydrated(page, '/', 'text=Monitoring Stok Dijeda');
		const nav = page.locator('nav').last();
		await expect(nav.getByRole('link', { name: 'Stok' })).toHaveCount(0);
		for (const width of [390, 700]) {
			await page.setViewportSize({ width, height: 844 });
			const navBox = await nav.boundingBox();
			const kasirBox = await nav.getByRole('link', { name: 'Kasir' }).boundingBox();
			expect(navBox).not.toBeNull();
			expect(kasirBox).not.toBeNull();
			// Toleransi 2px untuk pembulatan subpixel antar viewport/browser.
			expect(
				Math.abs(kasirBox!.x + kasirBox!.width / 2 - (navBox!.x + navBox!.width / 2))
			).toBeLessThanOrEqual(2);
		}
		await expect(nav.getByRole('link', { name: 'Pengaturan' })).toHaveCount(0);
		await expect(nav.getByRole('link', { name: 'Antrean' })).toBeVisible();
		await expect(nav.getByRole('link')).toHaveCount(5);
		await expect(nav.getByRole('link').nth(0)).toHaveAttribute('aria-label', 'Beranda');
		await expect(nav.getByRole('link').nth(1)).toHaveAttribute('aria-label', 'Catat');
		await expect(nav.getByRole('link').nth(2)).toHaveAttribute('aria-label', 'Kasir');
		await expect(nav.getByRole('link').nth(3)).toHaveAttribute('aria-label', 'Antrean');
		await expect(nav.getByRole('link').nth(4)).toHaveAttribute('aria-label', 'Laporan');
	});

	test('ignored mode keeps Pengaturan in the sidebar and drops the Beranda shortcut on md+', async ({
		page
	}) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'ignored', revision: 1 });
		await page.setViewportSize({ width: 1024, height: 800 });
		await gotoHydrated(page, '/', 'text=Pendapatan Hari Ini');
		const nav = page.getByRole('navigation', { name: 'Navigasi utama' });
		// Stok menghilang hanya setelah kebijakan stok "ignored" dimuat; expect menunggu itu.
		await expect(nav.getByRole('link', { name: 'Stok' })).toHaveCount(0);
		await expect(nav.getByRole('link', { name: 'Pengaturan' })).toBeVisible();
		await expect(nav.getByRole('link').last()).toHaveAttribute('aria-label', 'Pengaturan');
		await expect(page.getByRole('link', { name: 'Pengaturan' })).toHaveCount(1);

		// HP: bilah bawah tanpa Pengaturan, jalurnya kembali lewat tombol di Beranda.
		await page.setViewportSize({ width: 390, height: 844 });
		await expect(nav.getByRole('link', { name: 'Pengaturan' })).toHaveCount(0);
		await expect(page.getByRole('link', { name: 'Pengaturan' })).toHaveCount(1);
	});

	test('tracked mode keeps Stok in the navigation', async ({ page }) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'tracked', revision: 0 });
		await gotoHydrated(page, '/', 'text=Pendapatan Hari Ini');
		await expect(page.getByRole('main', { name: 'Dashboard', exact: true })).toBeVisible();
		const nav = page.getByRole('navigation', { name: 'Navigasi utama', exact: true });
		await expect(nav.getByRole('link', { name: 'Stok' })).toBeVisible();
		await expect(nav.getByRole('link', { name: 'Antrean' })).toBeVisible();
		await expect(nav.getByRole('link', { name: 'Pengaturan' })).toBeVisible();
		await expect(nav.getByRole('link')).toHaveCount(7);
		await expect(nav.getByRole('link').nth(0)).toHaveAttribute('aria-label', 'Beranda');
		await expect(nav.getByRole('link').nth(1)).toHaveAttribute('aria-label', 'Catat');
		await expect(nav.getByRole('link').nth(2)).toHaveAttribute('aria-label', 'Antrean');
		await expect(nav.getByRole('link').nth(3)).toHaveAttribute('aria-label', 'Kasir');
		await expect(nav.getByRole('link').nth(4)).toHaveAttribute('aria-label', 'Stok');
		await expect(nav.getByRole('link').nth(5)).toHaveAttribute('aria-label', 'Laporan');
		await expect(nav.getByRole('link').nth(6)).toHaveAttribute('aria-label', 'Pengaturan');
		// 767px = bilah bawah terlebar sebelum breakpoint md beralih ke rel samping.
		for (const width of [320, 360, 390, 767]) {
			await page.setViewportSize({ width, height: 844 });
			await page.evaluate(
				() =>
					new Promise<void>((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
					)
			);
			const metrics = await nav.evaluate((nav) => {
				const items = Array.from(nav.querySelectorAll('a')).map((link) => {
					const rect = link.getBoundingClientRect();
					return {
						label: link.getAttribute('aria-label'),
						left: rect.left,
						right: rect.right,
						width: rect.width,
						height: rect.height
					};
				});
				const hero = items.find((item) => item.label === 'Kasir');
				return {
					documentWidth: document.documentElement.scrollWidth,
					centerOffset: hero
						? Math.abs(hero.left + hero.width / 2 - window.innerWidth / 2)
						: Number.POSITIVE_INFINITY,
					minimumTargetWidth: Math.min(...items.map((item) => item.width)),
					minimumTargetHeight: Math.min(...items.map((item) => item.height)),
					items,
					overlaps: items.some(
						(item, index) => index > 0 && item.left < items[index - 1].right - 0.1
					),
					settingsLabel: nav
						.querySelector('a[aria-label="Pengaturan"]')
						?.querySelector('span')
						?.innerText.trim()
				};
			});
			expect(metrics.documentWidth).toBe(width);
			expect(metrics.centerOffset).toBeLessThanOrEqual(2);
			expect(
				metrics.minimumTargetWidth,
				`${width}px nav links: ${JSON.stringify(metrics.items)}`
			).toBeGreaterThanOrEqual(44);
			expect(metrics.minimumTargetHeight).toBeGreaterThanOrEqual(44);
			expect(metrics.overlaps).toBe(false);
			expect(metrics.settingsLabel).toBe(width < 420 ? 'Atur' : 'Pengaturan');
		}
	});

	test('tablet and desktop use a full-height left sidebar that never covers page content', async ({
		page
	}) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'tracked', revision: 0 });
		await gotoHydrated(page, '/', 'text=Buka Kasir');
		const nav = page.getByRole('navigation', { name: 'Navigasi utama' });
		const labels = ['Beranda', 'Catat', 'Antrean', 'Kasir', 'Stok', 'Laporan', 'Pengaturan'];
		for (const width of [768, 1024, 1440]) {
			await page.setViewportSize({ width, height: 800 });
			await page.evaluate(
				() =>
					new Promise<void>((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
					)
			);
			const metrics = await page.evaluate(() => {
				const nav = document.querySelector('nav[aria-label="Navigasi utama"]');
				if (!nav) throw new Error('Side navigation is missing');
				const navRect = nav.getBoundingClientRect();
				const content = nav.parentElement?.firstElementChild;
				if (!content) throw new Error('Page content is missing');
				const items = Array.from(nav.querySelectorAll('a')).map((link) => {
					const rect = link.getBoundingClientRect();
					return { label: link.getAttribute('aria-label'), top: rect.top, bottom: rect.bottom };
				});
				return {
					documentWidth: document.documentElement.scrollWidth,
					position: getComputedStyle(nav).position,
					navLeft: navRect.left,
					navRight: navRect.right,
					navTop: navRect.top,
					navBottom: navRect.bottom,
					contentLeft: content.getBoundingClientRect().left,
					contentPaddingLeft: parseFloat(getComputedStyle(content).paddingLeft),
					labels: items.map((item) => item.label),
					stacked: items.every(
						(item, index) => index === 0 || item.top >= items[index - 1].bottom - 0.1
					)
				};
			});
			expect(metrics.documentWidth).toBe(width);
			expect(metrics.position).toBe('fixed');
			expect(metrics.labels).toEqual(labels);
			expect(metrics.stacked, `${width}px items must stack vertically`).toBe(true);
			expect(metrics.navLeft).toBe(0);
			expect(metrics.navTop).toBe(0);
			expect(metrics.navBottom).toBe(800);
			expect(
				metrics.contentPaddingLeft,
				`${width}px content must start right of the sidebar`
			).toBeGreaterThanOrEqual(metrics.navRight);
			for (const label of labels) {
				await expect(nav.getByRole('link', { name: label })).toBeVisible();
			}
		}
		await expect(nav.getByRole('link', { name: 'Beranda' })).toHaveAttribute(
			'aria-current',
			'page'
		);
	});

	test('sidebar scrolls inside itself when the viewport is shorter than its items', async ({
		page
	}) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'tracked', revision: 0 });
		await page.setViewportSize({ width: 800, height: 360 });
		await gotoHydrated(page, '/', 'text=Buka Kasir');
		const nav = page.getByRole('navigation', { name: 'Navigasi utama' });
		const box = await nav.boundingBox();
		expect(box).not.toBeNull();
		expect(box!.y).toBeGreaterThanOrEqual(0);
		expect(box!.y + box!.height).toBeLessThanOrEqual(360);
		await nav.getByRole('link', { name: 'Pengaturan' }).scrollIntoViewIfNeeded();
		await expect(nav.getByRole('link', { name: 'Pengaturan' })).toBeInViewport();
	});
});
