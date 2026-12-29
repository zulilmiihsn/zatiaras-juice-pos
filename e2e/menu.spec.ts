import { expect, test, type Page } from '@playwright/test';
import { loginAsOwner } from './helpers';

// Kartu manajemen menu: div.group dengan tombol buka sebagai anak langsung;
// tombol aksi (hapus, ubah stok) adalah saudaranya, bukan anak tombol buka.
function managedCard(page: Page, name: string) {
	return page
		.locator('div.group', { hasText: name })
		.filter({ has: page.locator('xpath=./button') });
}

test.describe('Menu Management Behavioral Flows', () => {
	test('menu route protects unauthorized access and enforces security boundary', async ({
		page
	}) => {
		await page.goto('/pengaturan/pemilik/manajemenmenu');
		// Must protect endpoint from unauthenticated access
		await expect(page).toHaveURL(/\/login/);
		await expect(page.getByLabel('Pilih Cabang')).toBeVisible();
	});

	test('login page contains required branches in selector', async ({ page }) => {
		await page.goto('/login');
		const branchSelect = page.getByLabel('Pilih Cabang');
		await expect(branchSelect).toBeVisible();

		// Check options
		const options = await branchSelect.locator('option').allTextContents();
		expect(options.some((opt) => /samarinda/i.test(opt))).toBe(true);
		expect(options.some((opt) => /balikpapan/i.test(opt))).toBe(true);
	});

	test('delete dialog opens with correct copy and cancel closes without deleting', async ({
		page
	}) => {
		await loginAsOwner(page);
		await page.goto('/pengaturan/pemilik/manajemenmenu');
		const deleteButton = page.getByRole('button', { name: 'Hapus Menu', exact: true }).first();
		await expect(deleteButton).toBeVisible({ timeout: 60_000 });
		await deleteButton.click();
		await expect(page.getByRole('heading', { name: 'Hapus Menu?' })).toBeVisible();
		await expect(page.getByText('Menu yang dihapus tidak dapat dikembalikan')).toBeVisible();
		await page.getByRole('button', { name: 'Batal', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'Hapus Menu?' })).toBeHidden();
	});

	test('owner marks a menu sold out, survives a reload, then makes it available again', async ({
		page
	}) => {
		await loginAsOwner(page);
		await page.goto('/pengaturan/pemilik/manajemenmenu');
		const status = page.getByRole('switch').first();
		await expect(status).toHaveAttribute('aria-checked', 'true', { timeout: 60_000 });
		await expect(async () => {
			await status.click();
			await expect(status).toHaveAttribute('aria-checked', 'false', { timeout: 5000 });
		}).toPass({ timeout: 60_000 });
		await expect(status).toContainText('Habis');
		await page.reload();
		await expect(status).toHaveAttribute('aria-checked', 'false', { timeout: 60_000 });
		await expect(status).toBeEnabled();
		await expect(async () => {
			await status.click();
			await expect(status).toHaveAttribute('aria-checked', 'true', { timeout: 5000 });
		}).toPass({ timeout: 60_000 });
		await expect(status).toContainText('Tersedia');
	});

	test('owner sees which ingredient locks a menu while stock is tracked', async ({ page }) => {
		// Beranda memuat dan menyimpan produk segera setelah login. Pasang semua data uji lebih dulu.
		await page.route(/\/api\/produk\?/, (route) =>
			route.fulfill({
				json: [
					{
						id: 'm-kurang',
						nama: 'Jus Kurang Bahan',
						harga: 15000,
						lacak_bahan: true,
						is_active: true
					},
					{
						id: 'm-cukup',
						nama: 'Jus Cukup Bahan',
						harga: 15000,
						lacak_bahan: true,
						is_active: true
					}
				]
			})
		);
		await page.route(/\/api\/bahan\?/, (route) =>
			route.fulfill({
				json: [
					{ id: 'b-alpukat', nama: 'Alpukat', satuan: 'gram', stok_saat_ini: 50, is_active: true },
					{ id: 'b-apel', nama: 'Apel', satuan: 'gram', stok_saat_ini: 500, is_active: true }
				]
			})
		);
		await page.route(/\/api\/resep-produk/, (route) =>
			route.fulfill({
				json: [
					{ id: 'r1', produk_id: 'm-kurang', bahan_id: 'b-alpukat', jumlah_per_item: 100 },
					{ id: 'r2', produk_id: 'm-cukup', bahan_id: 'b-apel', jumlah_per_item: 100 }
				]
			})
		);
		await loginAsOwner(page);
		await page.goto('/pengaturan/pemilik/manajemenmenu');
		await expect(page.getByRole('switch', { name: 'Jus Kurang Bahan' })).toContainText(
			'Bahan Alpukat habis',
			{ timeout: 60_000 }
		);
		await expect(page.getByRole('switch', { name: 'Jus Cukup Bahan' })).toContainText('Tersedia');
	});

	test('kategori form creates then deletes without leftovers', async ({ page }) => {
		await loginAsOwner(page);
		await page.goto('/pengaturan/pemilik/manajemenmenu');
		// Tunggu hidrasi + tab Menu default terisi agar klik tab tak hilang pre-hidrasi.
		await expect(page.getByRole('button', { name: 'Tambah Menu' })).toBeVisible({
			timeout: 60_000
		});
		// Hidrasi halaman berat tertinggal dari paint SSR: klik tab bisa hilang
		// sebelum listener Svelte terpasang. Ulangi sampai efek terlihat.
		const tambahKategori = page
			.getByRole('button', { name: 'Tambah Kategori', exact: true })
			.first();
		await expect(async () => {
			await page.getByRole('button', { name: 'Kategori', exact: true }).click({ timeout: 15_000 });
			await expect(tambahKategori).toBeVisible({ timeout: 2000 });
		}).toPass({ timeout: 60_000, intervals: [500] });
		await tambahKategori.click();
		await expect(page.getByRole('heading', { name: 'Tambah Kategori' })).toBeVisible();

		const name = `Kat UAT ${Date.now() % 100000}`;
		await page.getByLabel('Nama Kategori').fill(name);
		await page.getByRole('button', { name: 'Simpan Kategori', exact: true }).click();
		const card = managedCard(page, name);
		await expect(card).toBeVisible({ timeout: 60_000 });
		await expect(page.getByRole('heading', { name: 'Tambah Kategori' })).toBeHidden();

		await card.getByRole('button', { name: 'Hapus Kategori', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'Hapus Kategori?' })).toBeVisible();
		await page.getByRole('button', { name: 'Hapus', exact: true }).click();
		await expect(card).toBeHidden({ timeout: 60_000 });
	});

	test('ekstra form creates then deletes without leftovers', async ({ page }) => {
		await loginAsOwner(page);
		await page.goto('/pengaturan/pemilik/manajemenmenu');
		await expect(page.getByRole('button', { name: 'Tambah Menu' })).toBeVisible({
			timeout: 60_000
		});
		const tambahEkstra = page.getByRole('button', { name: 'Tambah Tambahan', exact: true }).first();
		await expect(async () => {
			await page.getByRole('button', { name: 'Tambahan', exact: true }).click({ timeout: 15_000 });
			await expect(tambahEkstra).toBeVisible({ timeout: 2000 });
		}).toPass({ timeout: 60_000, intervals: [500] });
		await tambahEkstra.click();
		await expect(page.getByRole('heading', { name: 'Tambah Tambahan' })).toBeVisible();

		const name = `Eks UAT ${Date.now() % 100000}`;
		await page.getByLabel('Nama Tambahan').fill(name);
		await page.getByLabel('Harga Tambahan').fill('3000');
		await page.getByRole('button', { name: 'Simpan Tambahan', exact: true }).click();
		const card = managedCard(page, name);
		await expect(card).toBeVisible({ timeout: 60_000 });
		await expect(page.getByRole('heading', { name: 'Tambah Tambahan' })).toBeHidden();

		await card.getByRole('button', { name: 'Hapus Tambahan', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'Hapus Ekstra?' })).toBeVisible();
		await page.getByRole('button', { name: 'Hapus', exact: true }).click();
		await expect(card).toBeHidden({ timeout: 60_000 });
	});

	test('menu form creates then deletes without leftovers', async ({ page }) => {
		await loginAsOwner(page);
		await page.goto('/pengaturan/pemilik/manajemenmenu');
		const tambahMenu = page.getByRole('button', { name: 'Tambah Menu', exact: true }).first();
		await expect(tambahMenu).toBeVisible({ timeout: 60_000 });
		// Klik bisa hilang pre-hidrasi seperti tab: ulangi sampai modal terbuka.
		const tambahHeading = page.getByRole('heading', { name: 'Tambah Menu Baru' });
		await expect(async () => {
			await tambahMenu.click({ timeout: 15_000 });
			await expect(tambahHeading).toBeVisible({ timeout: 2000 });
		}).toPass({ timeout: 60_000, intervals: [500] });

		const name = `Menu UAT ${Date.now() % 100000}`;
		await page.getByLabel('Nama Menu').fill(name);
		await page.getByLabel('Harga Reguler').fill('12000');
		await page.getByRole('button', { name: 'Simpan Menu', exact: true }).click();
		const card = managedCard(page, name);
		await expect(card).toBeVisible({ timeout: 60_000 });
		await expect(page.getByRole('heading', { name: 'Tambah Menu Baru' })).toBeHidden();

		await card.getByRole('button', { name: 'Hapus Menu', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'Hapus Menu?' })).toBeVisible();
		await page.getByRole('button', { name: 'Hapus', exact: true }).click();
		await expect(card).toBeHidden({ timeout: 60_000 });
	});

	test('bahan form deletes unused ingredients and protects stock history', async ({ page }) => {
		await loginAsOwner(page);
		await page.goto('/pengaturan/pemilik/manajemenmenu');
		await expect(page.getByRole('button', { name: 'Tambah Menu' })).toBeVisible({
			timeout: 60_000
		});
		const tambahBahan = page.getByRole('button', { name: 'Tambah Bahan', exact: true }).first();
		await expect(async () => {
			await page.getByRole('button', { name: 'Bahan', exact: true }).click({ timeout: 15_000 });
			await expect(tambahBahan).toBeVisible({ timeout: 2000 });
		}).toPass({ timeout: 60_000, intervals: [500] });
		await tambahBahan.click();
		await expect(page.getByRole('heading', { name: 'Tambah Bahan Baku' })).toBeVisible();

		const unusedName = `Bahan kosong ${Date.now() % 100000}`;
		await page.getByLabel('Nama Bahan').fill(unusedName);
		await page.getByRole('button', { name: 'Simpan Bahan', exact: true }).click();
		const unusedCard = managedCard(page, unusedName);
		await expect(unusedCard).toBeVisible({ timeout: 60_000 });
		await unusedCard.getByRole('button', { name: 'Hapus Bahan Baku', exact: true }).click();
		await page.getByRole('button', { name: 'Hapus', exact: true }).click();
		await expect(unusedCard).toBeHidden({ timeout: 60_000 });
		await tambahBahan.click();
		await expect(page.getByRole('heading', { name: 'Tambah Bahan Baku' })).toBeVisible();
		const name = `Bahan UAT ${Date.now() % 100000}`;
		await page.getByLabel('Nama Bahan').fill(name);
		await page.getByRole('button', { name: 'Simpan Bahan', exact: true }).click();
		const card = managedCard(page, name);
		await expect(card).toBeVisible({ timeout: 60_000 });
		await expect(page.getByRole('heading', { name: 'Tambah Bahan Baku' })).toBeHidden();

		await card.getByRole('button', { name: 'Ubah Stok Bahan', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'Ubah Stok Bahan' })).toBeVisible();
		await page.getByLabel('Jumlah Perubahan').fill('2');
		await page.getByRole('button', { name: 'Simpan', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'Ubah Stok Bahan' })).toBeHidden();

		await card.getByRole('button', { name: 'Hapus Bahan Baku', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'Hapus Bahan?' })).toBeVisible();
		const rejection = page.waitForResponse(
			(response) =>
				response.request().method() === 'DELETE' && response.url().includes('/api/bahan')
		);
		await page.getByRole('button', { name: 'Hapus', exact: true }).click();
		expect((await rejection).status()).toBe(409);
		await expect(card).toBeVisible();
		await expect(
			page.getByText(/Bahan memiliki riwayat stok dan tidak dapat dihapus/)
		).toBeVisible();
	});
});
