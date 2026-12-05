import { expect, test, type Page } from '@playwright/test';
import { loginAsOwner } from './helpers';

async function openCashSheet(page: Page) {
	await page.goto('/pos');
	const product = page.getByRole('button', { name: /(?:Pilih|Tambah) Es Teh UAT/ });
	await expect(product).toBeVisible({ timeout: 60000 });
	await product.click();
	await page.getByRole('button', { name: 'Jumbo Rp 10.000', exact: true }).click();
	await page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();
	await page.getByRole('button', { name: /^Bayar Rp/ }).click();
	await expect(page).toHaveURL(/\/pos\/bayar$/);
	await page.getByLabel('Nama Pelanggan').fill('UAT Sheet Enter');
	await page.getByRole('button', { name: 'Tunai', exact: true }).click();
	const confirm = page.getByRole('button', { name: 'Konfirmasi & Proses Transaksi' });
	const title = page.getByText('Pembayaran Tunai', { exact: true });
	for (let attempt = 0; attempt < 3 && (await title.count()) === 0; attempt++) {
		await confirm.click();
		await title.waitFor({ timeout: 20000 }).catch(() => undefined);
	}
	await expect(title).toBeVisible({ timeout: 15000 });
	const sheet = page.getByRole('dialog', { name: 'Pembayaran Tunai' });
	await expect(sheet).toBeVisible({ timeout: 15000 });
	return sheet;
}

// Enter di input kasir tak boleh buang sheet; nilai utuh.
test('enter in cash input keeps sheet and value', async ({ page }) => {
	await loginAsOwner(page);
	const sheet = await openCashSheet(page);
	const cashInput = sheet.getByPlaceholder('0');
	await cashInput.focus();
	await cashInput.pressSequentially('50000', { delay: 30 });
	await expect(cashInput).toHaveValue('50.000');
	await page.keyboard.press('Enter');
	// Tunggu aktif penutupan sheet: lolos hanya bila Enter tidak memicu outro modal.
	const sheetClosed = await sheet
		.waitFor({ state: 'hidden', timeout: 500 })
		.then(() => true)
		.catch(() => false);
	expect(sheetClosed).toBe(false);
	await expect(sheet).toBeVisible();
	await expect(cashInput).toBeFocused();
	await expect(cashInput).toHaveValue('50.000');

	// Tombol tetap aktif (aktivasi button utuh): Uang Pas mengisi nominal.
	await page.getByRole('button', { name: /^Uang Pas/ }).click();
	await expect(cashInput).not.toHaveValue('');

	// Escape batalkan + fokus aman (sheet tutup, halaman bayar utuh).
	await cashInput.focus();
	await page.keyboard.press('Escape');
	await expect(sheet).toBeHidden({ timeout: 10000 });
	await expect(page).toHaveURL(/\/pos\/bayar$/);
});
