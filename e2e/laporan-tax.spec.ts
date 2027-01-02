import { expect, test, type Page } from '@playwright/test';
import { loginAsOwner } from './helpers';

const isAggregateUrl = (url: string): boolean => new URL(url).pathname === '/api/reports/aggregate';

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
	const reportResponse = page.waitForResponse((res) => isAggregateUrl(res.url()) && res.ok());
	await page.getByRole('button', { name: 'Terapkan', exact: true }).click();
	// Tunggu sheet filter tertutup dan respons laporan selesai sebelum langkah berikutnya.
	await expect(page.getByRole('button', { name: 'Terapkan', exact: true })).toBeHidden({
		timeout: 15000
	});
	await (await reportResponse).finished();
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
	const initialReport = page.waitForResponse((res) => isAggregateUrl(res.url()) && res.ok());
	await page.goto('/laporan');
	await expect(page).toHaveURL(/\/laporan/);
	await expect(page.getByRole('main', { name: 'Halaman laporan keuangan' })).toBeVisible();
	await (await initialReport).finished();
	const { calls } = await installAggregateCounter(page);

	await applyFilterType(page, 'Mingguan');
	await applyFilterType(page, 'Bulanan');
	await applyFilterType(page, 'Harian');
	const settled = calls();
	const taxRefreshResponse = page.waitForResponse((res) => isAggregateUrl(res.url()) && res.ok());
	await fireTaxEvent(page);
	await (await taxRefreshResponse).finished();
	const unexpectedExtraRefresh = await page
		.waitForRequest((req) => isAggregateUrl(req.url()), { timeout: 600 })
		.then(() => true)
		.catch(() => false);
	expect(unexpectedExtraRefresh).toBe(false);
	expect(calls()).toBe(settled + 1);
});

// State mati tak reload saat event pajak datang.
test('destroyed report ignores tax events', async ({ page }) => {
	await loginAsOwner(page, test.info().title);
	const initialReport = page.waitForResponse((res) => isAggregateUrl(res.url()) && res.ok());
	await page.goto('/laporan');
	await expect(page).toHaveURL(/\/laporan/);
	await expect(page.getByRole('main', { name: 'Halaman laporan keuangan' })).toBeVisible();
	await (await initialReport).finished();
	const { calls } = await installAggregateCounter(page);

	await page.getByRole('link', { name: 'Beranda' }).first().click();
	await expect(page).toHaveURL(/\/$/);
	await expect(page.getByRole('main', { name: 'Halaman laporan keuangan' })).toBeHidden();
	await expect(page.getByRole('main', { name: 'Dashboard' })).toBeVisible();
	const settled = calls();
	const unexpectedRefresh = page
		.waitForRequest((req) => isAggregateUrl(req.url()), { timeout: 600 })
		.then(() => true)
		.catch(() => false);
	await fireTaxEvent(page);
	expect(await unexpectedRefresh).toBe(false);
	expect(calls()).toBe(settled);
});

test('owner downloads the report as a PDF', async ({ page }) => {
	await loginAsOwner(page, test.info().title);
	const report = page.waitForResponse((res) => isAggregateUrl(res.url()) && res.ok());
	await page.goto('/laporan');
	await (await report).finished();
	const download = page.waitForEvent('download');
	await page.getByRole('button', { name: 'Unduh Laporan PDF' }).click();
	expect((await download).suggestedFilename()).toMatch(/^Laporan_Keuangan_Zatiaras_.+\.pdf$/);
	await expect(page.getByText('Laporan PDF berhasil diunduh!')).toBeVisible();
});
