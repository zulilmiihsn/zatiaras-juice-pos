import { expect } from '@playwright/test';

export async function verifyBrowserRollback({
	browser,
	origin,
	branch,
	username,
	password,
	errors
}) {
	const page = await browser.newPage({ serviceWorkers: 'block' });
	await page.goto(origin + '/login');
	await expect(page.locator('form[data-hydrated="true"]')).toBeVisible();
	await page.getByLabel('Pilih Cabang').selectOption(branch);
	await page.getByPlaceholder('Masukkan username').fill(username);
	await page.getByPlaceholder('Masukkan password').fill(password);
	await page.getByRole('button', { name: 'Masuk', exact: true }).click();
	await expect(page).toHaveURL(origin + '/');
	let mode = { shift: 'closed', pending: 2, paused: false };
	let reads = 0;
	await page.route('**/api/perangkat-kasir', (route) => {
		if (route.request().method() !== 'GET') return route.continue();
		reads++;
		return route.fulfill({ json: mode });
	});
	await page.goto(origin + '/pengaturan');
	const card = page.getByRole('link', { name: /Status dan Sinkron Kasir/ });
	await expect(card).toHaveCount(0);
	await page.getByRole('link', { name: 'Kelola usaha' }).click();
	await expect(card).toBeVisible();
	expect(reads).toBe(0);
	await card.click();
	await expect(page).toHaveURL(origin + '/pengaturan/pemilik/kasir');
	const catalog = page.getByRole('button', { name: 'Perbarui katalog kasir' });
	const activate = page.getByRole('button', { name: 'Siapkan kasir cabang' });
	const refresh = page.getByRole('button', { name: 'Periksa status', exact: true });
	await expect(page.locator('dt')).toHaveText(['Status toko', 'Menunggu sinkron']);
	await expect(page.locator('dd')).toHaveText(['Tutup', '2']);
	await expect(activate).toHaveCount(0);
	mode = { shift: 'uninitialized', pending: 0, paused: false };
	await refresh.click();
	await expect(activate).toBeDisabled();
	mode = { shift: 'closed', pending: 0, paused: true };
	await refresh.click();
	await expect(page.getByText('Kasir sedang dijeda.')).toBeVisible();
	await expect(activate).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Daftarkan HP ini' })).toHaveCount(0);
	await expect(catalog).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Kembali ke kasir lama' })).toHaveCount(0);
	const csrf = await page.request.get(origin + '/api/csrf');
	expect(csrf.ok()).toBe(true);
	const response = await page.request.patch(origin + '/api/perangkat-kasir', {
		headers: { origin, 'x-csrf-token': (await csrf.json()).token },
		data: { confirm: `rollback-${branch}-production` }
	});
	expect(response.ok(), `${branch}: ${await response.text()} ${errors.join('; ')}`).toBe(true);
	expect(errors).toEqual([]);
}
