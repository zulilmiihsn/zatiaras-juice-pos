import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { csrfMutate, ownerUsernameForTest } from '../helpers';

export async function waitForNotificationSettings(page: Page) {
	await expect(
		page.getByText('Notifikasi dalam aplikasi siap untuk cabang sesi ini.', { exact: true })
	).toBeVisible({ timeout: 30_000 });
}

export async function selectTab(page: Page, name: string) {
	const tab = page.getByRole('tab', { name, exact: true });
	await expect(async () => {
		await tab.click();
		await expect(tab).toHaveAttribute('aria-selected', 'true');
	}).toPass({ timeout: 30_000 });
}

export async function login(
	page: Page,
	branch = 'samarinda',
	username = ownerUsernameForTest(test.info().title)
) {
	const password = process.env.UAT_PASSWORD;
	if (!password) throw new Error('UAT_PASSWORD dari runner terisolasi wajib tersedia');
	await page.goto('/login', { waitUntil: 'domcontentloaded' });
	await expect(page.locator('form[data-hydrated="true"]')).toBeVisible({ timeout: 60_000 });
	await page.getByLabel('Pilih Cabang').selectOption(branch);
	await page.getByPlaceholder('Masukkan username').fill(username);
	await page.getByPlaceholder('Masukkan password').fill(password);
	// Separate server authentication from navigation: cold module loading must not consume the auth deadline.
	const authenticated = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === '/api/veriflogin' &&
			response.request().method() === 'POST',
		{ timeout: 30_000 }
	);
	await page.getByRole('button', { name: 'Masuk', exact: true }).click();
	expect((await authenticated).status()).toBe(200);
	await expect(page).toHaveURL(/\/$/);
	await page.goto('/pengaturan/antrean', { waitUntil: 'domcontentloaded' });
	await waitForNotificationSettings(page);
}

export async function device(
	browser: Browser,
	baseURL: string | undefined
): Promise<{ context: BrowserContext; page: Page }> {
	const context = await browser.newContext({ baseURL });
	if (!baseURL) throw new Error('baseURL dari runner terisolasi wajib tersedia');
	// Remote fonts/images are not an authentication or notification readiness dependency.
	const origin = new URL(baseURL).origin;
	await context.route('**/*', async (route) => {
		if (new URL(route.request().url()).origin === origin) await route.continue();
		else await route.abort();
	});
	await context.addInitScript(() => {
		const observed = window as typeof window & {
			antreanChimeStarts: number;
			antreanGainPeaks: number[];
		};
		observed.antreanChimeStarts = 0;
		observed.antreanGainPeaks = [];
		const createGain = AudioContext.prototype.createGain;
		AudioContext.prototype.createGain = function () {
			const gain = createGain.call(this);
			const ramp = gain.gain.linearRampToValueAtTime.bind(gain.gain);
			gain.gain.linearRampToValueAtTime = (value: number, time: number) => {
				observed.antreanGainPeaks.push(value);
				return ramp(value, time);
			};
			return gain;
		};
		const create = AudioContext.prototype.createOscillator;
		AudioContext.prototype.createOscillator = function () {
			const oscillator = create.call(this);
			const start = oscillator.start.bind(oscillator);
			oscillator.start = (when?: number) => {
				if (
					[659.25, 783.99, 987.77].some(
						(frequency) => Math.abs(oscillator.frequency.value - frequency) < 0.1
					)
				)
					observed.antreanChimeStarts++;
				start(when);
			};
			return oscillator;
		};
	});
	try {
		const page = await context.newPage();
		await login(page);
		return { context, page };
	} catch (error) {
		await Promise.allSettled([context.close()]); // Keep the original startup/auth assertion if teardown also fails.
		throw error;
	}
}

export async function local(page: Page) {
	return page.evaluate(async () => {
		// The browser must load the actual Vite module; a Node static import cannot access browser IndexedDB.
		const path = '/src/lib/utils/orderNotificationLocal.ts';
		const module = await import(/* @vite-ignore */ path);
		return module.readNotificationContext();
	});
}

export async function chimeStarts(page: Page): Promise<number> {
	return page.evaluate(
		() => (window as typeof window & { antreanChimeStarts: number }).antreanChimeStarts
	);
}

export async function wake(page: Page) {
	await page.evaluate(() => window.dispatchEvent(new Event('focus')));
}

export async function checkout(
	page: Page,
	customer: string,
	offline = false
): Promise<{
	orderId: string;
	transactionId: string;
	requestBody: Record<string, unknown> | null;
}> {
	await page.goto('/pos', { waitUntil: 'domcontentloaded' });
	await page.getByRole('button', { name: /(?:Pilih|Tambah) Es Teh UAT/ }).click();
	await page.getByRole('button', { name: 'Jumbo Rp 10.000', exact: true }).click();
	await page.getByRole('button', { name: 'Sedikit Gula', exact: true }).click();
	await page.getByRole('button', { name: 'Tanpa Es', exact: true }).click();
	await page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();
	const cart = page.getByRole('button', { name: /^Buka keranjang/ });
	if (await cart.isVisible()) {
		await cart.click();
		await page.getByRole('button', { name: /^Lanjut ke Pembayaran/ }).click();
	} else await page.getByRole('button', { name: /^Bayar Rp/ }).click();
	await page.getByLabel('Nama Pelanggan').fill(customer);
	await page.getByRole('button', { name: 'Tunai', exact: true }).click();
	await page.getByRole('button', { name: 'Konfirmasi & Proses Transaksi', exact: true }).click();
	await page.getByPlaceholder('0', { exact: true }).fill('12000');
	if (offline) await page.context().setOffline(true);
	const response = offline
		? null
		: page.waitForResponse(
				(res) => res.url().endsWith('/api/pos/transaction') && res.request().method() === 'POST',
				// Timeout eksplisit agar kegagalan menunjuk tahap checkout,
				// bukan habis sebagai timeout 120s tanpa lokasi.
				{ timeout: 30_000 }
			);
	await page.getByRole('button', { name: 'Selesai', exact: true }).click();
	await expect(
		page.getByText(offline ? 'Transaksi Tersimpan' : 'Transaksi Berhasil!', { exact: true })
	).toBeVisible();
	if (!response) return { orderId: '', transactionId: '', requestBody: null };
	const result = await response;
	expect(result.ok()).toBe(true);
	const payload = (await result.json()).data;
	return {
		orderId: payload.buku_kas_id as string,
		transactionId: payload.transaction_id as string,
		requestBody: result.request().postDataJSON() as Record<string, unknown>
	};
}

export async function cleanup(page: Page, ids: string[]) {
	for (const id of ids) {
		const response = await csrfMutate(
			page,
			'DELETE',
			`/api/transaksi-kasir?transaction_id=${encodeURIComponent(id)}`,
			undefined
		);
		expect(response.status(), `Void cleanup failed for ${id}: ${await response.text()}`).toBe(200);
	}
}

export type NotificationDevice = Awaited<ReturnType<typeof device>>;

// Cold Vite/auth bootstrap is fixture setup, not the relogin behavior's unchanged 120s deadline.
export const reloginTest = test.extend<{
	devices: { a: NotificationDevice; b: NotificationDevice; ids: string[] };
}>({
	devices: [
		async ({ browser, baseURL }, use) => {
			const a = await device(browser, baseURL);
			let b: NotificationDevice | undefined;
			const ids: string[] = [];
			try {
				b = await device(browser, baseURL);
				await use({ a, b, ids });
			} finally {
				try {
					await cleanup(a.page, ids);
				} finally {
					try {
						await b?.context.close();
					} finally {
						await a.context.close();
					}
				}
			}
		},
		{ timeout: 120_000 }
	]
});
