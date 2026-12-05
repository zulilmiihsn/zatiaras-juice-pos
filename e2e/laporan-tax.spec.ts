import { expect, test, type Page } from '@playwright/test';
import { loginAsOwner } from './helpers';

async function installAggregateCounter(page: Page): Promise<{ calls: () => number }> {
	let calls = 0;
	await page.route('**/api/reports/aggregate?*', async (route) => {
		calls += 1;
		await route.continue();
	});
	return { calls: () => calls };
}

async function applyFilterType(page: Page, typeName: string): Promise<void> {
	await page.getByLabel('Filter laporan').click();
	await page.getByRole('button', { name: typeName, exact: true }).click();
	// Sheet closes before the request: do not count the last filter as a tax refresh.
	const [report] = await Promise.all([
		page.waitForResponse('**/api/reports/aggregate?*'),
		page.getByRole('button', { name: 'Terapkan', exact: true }).click()
	]);
	expect(report.ok()).toBe(true);
	await expect(page.getByRole('button', { name: 'Terapkan', exact: true })).toBeHidden({
		timeout: 15000
	});
}

async function fireTaxEvent(page: Page): Promise<void> {
	await page.evaluate(() => {
		window.dispatchEvent(new CustomEvent('zatiara:tax_settings_updated'));
	});
}

// Sesudah ganti filter berkali-kali, satu event pajak = satu refresh.
// Kunci perilaku (lolos di lama via runtuh timer, wajib tetap 1 di baru).
test('one tax event triggers one logical refresh', async ({ page }) => {
	await loginAsOwner(page, test.info().title);
	await page.goto('/laporan');
	await expect(page).toHaveURL(/\/laporan/);
	// Sengaja tidur: jendela "tidak ada yang terjadi", tak ada sinyal DOM untuk ditunggu.
	await page.waitForTimeout(2000);
	const { calls } = await installAggregateCounter(page);

	await applyFilterType(page, 'Mingguan');
	await applyFilterType(page, 'Bulanan');
	await applyFilterType(page, 'Harian');
	const settled = calls();
	await fireTaxEvent(page);
	await expect.poll(() => calls(), { timeout: 10000 }).toBeGreaterThan(settled);
	// Sengaja tidur: jendela "tidak ada yang terjadi", tak ada sinyal DOM untuk ditunggu.
	await page.waitForTimeout(2500);
	expect(calls()).toBe(settled + 1);
});

// State mati tak reload saat event pajak datang.
test('destroyed report ignores tax events', async ({ page }) => {
	await loginAsOwner(page, test.info().title);
	await page.goto('/laporan');
	await expect(page).toHaveURL(/\/laporan/);
	// Sengaja tidur: jendela "tidak ada yang terjadi", tak ada sinyal DOM untuk ditunggu.
	await page.waitForTimeout(2000);
	const { calls } = await installAggregateCounter(page);

	await page.getByRole('link', { name: 'Beranda' }).first().click();
	await expect(page).toHaveURL(/\/$/);
	// Sengaja tidur: jendela "tidak ada yang terjadi", tak ada sinyal DOM untuk ditunggu.
	await page.waitForTimeout(1000);
	const settled = calls();
	await fireTaxEvent(page);
	// Sengaja tidur: jendela "tidak ada yang terjadi", tak ada sinyal DOM untuk ditunggu.
	await page.waitForTimeout(2500);
	expect(calls()).toBe(settled);
});
