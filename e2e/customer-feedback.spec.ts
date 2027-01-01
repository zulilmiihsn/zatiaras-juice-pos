import { expect, test } from '@playwright/test';
import { loginAsOwner } from './helpers';

const shots = process.env.FEEDBACK_SHOTS;

test('masukan baru memberi tahu pemilik, lalu bisa dibalas dan diselesaikan', async ({ page }) => {
	const first = {
		id: '3f0c1f5e-7d0b-4c0e-9a51-0f6f3a1d2b4c',
		topic: 'Rasa',
		note: 'Jus mangganya kurang manis, tapi pelayanannya ramah.',
		orderId: 'ZT-ABC234',
		whatsapp: '6281234567890',
		createdAt: Date.now() - 60_000,
		done: false
	};
	let items = [first];
	let finishStatus = 502;
	await page.route('**/api/masukan', (route) => route.fulfill({ json: { data: items } }));
	await page.route('**/api/masukan/*/selesai', async (route) => {
		expect(route.request().url()).toContain(first.id);
		if (finishStatus === 200) items = items.map((item) => ({ ...item, done: true }));
		await route.fulfill({ status: finishStatus, json: { ok: finishStatus === 200 } });
	});
	await page.setViewportSize({ width: 390, height: 844 });
	await loginAsOwner(page);

	const banner = page.getByRole('complementary', { name: 'Notifikasi masukan pelanggan' });
	await expect(banner).toContainText('1 masukan baru dari pelanggan');
	if (shots) await page.screenshot({ path: `${shots}/pos-notif.png` });
	await banner.getByRole('link', { name: 'Baca masukan' }).click();
	await expect(page.getByText(first.note)).toBeVisible();
	await expect(banner).toHaveCount(0);
	await expect(page.getByRole('link', { name: /Balas WhatsApp/ })).toHaveAttribute(
		'href',
		/6281234567890/
	);
	if (shots) await page.screenshot({ path: `${shots}/pos-masukan.png` });

	// Kegagalan tidak boleh terlihat seperti selesai.
	const finish = page.getByRole('button', { name: 'Selesai' });
	await finish.click();
	await expect(page.getByRole('alert')).toBeVisible();
	await expect(finish).toBeVisible();

	// Sudah dibaca: tidak memberi tahu lagi, tetapi jumlah yang belum selesai tetap tampil.
	await page.goto('/pengaturan/pemilik');
	const tile = page.getByRole('link', { name: /Masukan Pelanggan/ });
	await expect(tile).toContainText('1 masukan belum selesai');
	await expect(banner).toHaveCount(0);
	if (shots) {
		await tile.scrollIntoViewIfNeeded();
		await page.screenshot({ path: `${shots}/pos-menu.png` });
	}

	finishStatus = 200;
	await tile.click();
	await finish.click();
	await expect(finish).toHaveCount(0);
	await expect(page.getByText('Selesai', { exact: true })).toBeVisible();
});
