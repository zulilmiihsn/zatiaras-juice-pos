import { expect, test, type Page } from '@playwright/test';
import { loginAsOwner } from './helpers';

function witaNow(): { date: string; time: string } {
	const now = new Date();
	const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Makassar' }).format(now);
	const time = new Intl.DateTimeFormat('en-GB', {
		timeZone: 'Asia/Makassar',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23'
	}).format(now);
	return { date, time };
}

async function expectWitaDefaults(page: Page) {
	await page.goto('/catat');
	const dateInput = page.locator('#tanggal-input');
	const timeInput = page.locator('#waktu-input');
	await expect(dateInput).toBeVisible({ timeout: 30000 });
	// Tunggu init klien mengisi default (SSR render kosong dulu).
	await expect.poll(() => dateInput.inputValue(), { timeout: 30000 }).not.toBe('');
	const expected = witaNow();
	expect(await dateInput.inputValue()).toBe(expected.date);
	// Toleransi 2 menit antara hitung ekspektasi dan render.
	const actual = await timeInput.inputValue();
	const toMin = (hm: string) => {
		const [h, m] = hm.split(':').map(Number);
		return h * 60 + m;
	};
	expect(Math.abs(toMin(actual) - toMin(expected.time))).toBeLessThanOrEqual(2);
}

// Default Catat ikut WITA walau zona perangkat asing.
test.describe('catat defaults on UTC-11 device', () => {
	test.use({ timezoneId: 'Pacific/Midway' });

	test('defaults match WITA on UTC-11 device', async ({ page }) => {
		await loginAsOwner(page, test.info().title);
		await expectWitaDefaults(page);
	});
});

test.describe('catat defaults on WIB device', () => {
	test.use({ timezoneId: 'Asia/Jakarta' });

	test('defaults match WITA on WIB device', async ({ page }) => {
		await loginAsOwner(page, test.info().title);
		await expectWitaDefaults(page);
	});
});
