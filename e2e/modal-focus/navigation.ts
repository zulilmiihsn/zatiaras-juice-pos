import { expect, test } from '@playwright/test';
import { loginAsOwner } from '../helpers';

export function registerNavigation() {
	test('browser back and forward preserve page positions when leaving an open modal', async ({
		page
	}) => {
		await loginAsOwner(page);
		await expect(page.getByRole('dialog')).toHaveCount(0);
		await page.evaluate(() => {
			document.body.style.minHeight = '3000px';
			document.documentElement.style.setProperty('scroll-behavior', 'auto', 'important');
			window.scrollTo({ top: 500, behavior: 'auto' });
		});
		expect(await page.evaluate(() => window.scrollY)).toBe(500);
		// Activate without Playwright scrolling the navigation link into view first.
		await page
			.getByRole('navigation', { name: 'Navigasi utama' })
			.getByRole('link', { name: 'Laporan', exact: true })
			.evaluate((node) => (node as HTMLElement).click());
		await expect(page).toHaveURL(/\/laporan$/);
		// URL changes before the report's async content necessarily makes the page scrollable.
		await expect(page.getByRole('heading', { name: 'Laporan Keuangan' })).toBeVisible();
		await expect
			.poll(() => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight))
			.toBeGreaterThanOrEqual(300);
		await page.evaluate(() => window.scrollTo({ top: 300, behavior: 'auto' }));
		expect(await page.evaluate(() => window.scrollY)).toBe(300);
		await page
			.getByRole('button', { name: 'Buka Asisten AI', exact: true })
			.evaluate((node) => (node as HTMLElement).click());
		await expect(
			page.getByRole('dialog', { name: 'Asisten AI Zatiaras', exact: true })
		).toBeVisible();
		await page.goBack();
		await expect(page).toHaveURL(/\/$/);
		await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(500);
		await page.goForward();
		await expect(page).toHaveURL(/\/laporan$/);
		await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(300);
		expect(await page.evaluate(() => document.body.style.position)).not.toBe('fixed');
	});

	test('cropper cancellation leaves its parent menu dialog locked and usable', async ({ page }) => {
		const errors: string[] = [];
		page.on('pageerror', (error) => errors.push(error.message));
		await loginAsOwner(page);
		await page
			.getByRole('navigation', { name: 'Navigasi utama' })
			.getByRole('link', { name: 'Pengaturan', exact: true })
			.click();
		await page.getByRole('link', { name: 'Kelola usaha', exact: true }).click();
		await page.getByRole('link', { name: /Manajemen Menu/ }).click();
		await expect(page).toHaveURL(/\/pengaturan\/pemilik\/manajemenmenu$/);
		await page.getByRole('button', { name: 'Tambah Menu', exact: true }).first().click();
		const parent = page.getByRole('dialog', { name: 'Tambah Menu Baru', exact: true });
		await expect(parent).toBeVisible();
		const data = await page.evaluate(() => {
			const canvas = document.createElement('canvas');
			canvas.width = canvas.height = 8;
			const context = canvas.getContext('2d');
			if (!context) throw new Error('Canvas fixture is unavailable');
			context.fillStyle = '#db2777';
			context.fillRect(0, 0, 8, 8);
			return canvas.toDataURL('image/png').split(',')[1];
		});
		await parent.locator('input[type="file"]').setInputFiles({
			name: 'uji-crop.png',
			mimeType: 'image/png',
			buffer: Buffer.from(data, 'base64')
		});
		const cropper = page.getByRole('dialog', { name: 'Potong gambar', exact: true });
		await expect(cropper).toBeVisible();
		await expect
			.poll(() => cropper.evaluate((node) => node.contains(document.activeElement)))
			.toBe(true);
		await page.screenshot({ path: test.info().outputPath('nested-cropper.png') });
		await page.keyboard.press('Escape');
		await expect(cropper).toHaveCount(0);
		await expect(parent).toBeVisible();
		expect(await page.evaluate(() => document.body.style.overflow)).toBe('hidden');
		await parent.getByLabel('Nama Menu').fill('Menu belum disimpan');
		await page.keyboard.press('Escape');
		await expect(parent).toHaveCount(0);
		expect(await page.evaluate(() => document.body.style.overflow)).not.toBe('hidden');
		expect(errors).toEqual([]);
	});

	test('failed login dialog traps focus and closes without leaving the page locked', async ({
		page
	}) => {
		await page.goto('/login');
		await expect(page.locator('form[data-hydrated="true"]')).toBeVisible({ timeout: 60_000 });
		await page.route('**/api/veriflogin', (route) =>
			route.fulfill({
				status: 401,
				json: { success: false, message: 'Kredensial uji tidak valid' }
			})
		);
		await page.getByPlaceholder('Masukkan username').fill('uji-dialog');
		await page.getByPlaceholder('Masukkan password').fill('SandiUjiModal123!');
		await page.getByRole('button', { name: 'Masuk', exact: true }).click();
		const dialog = page.getByRole('dialog', { name: 'Login Gagal', exact: true });
		await expect(dialog).toBeVisible();
		await page.keyboard.press('Tab');
		expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);
		await page.keyboard.press('Escape');
		await expect(dialog).toHaveCount(0);
		expect(await page.evaluate(() => document.body.style.overflow)).not.toBe('hidden');
	});
}
