import { expect, test } from '@playwright/test';
import { loginAsOwner } from '../helpers';
import {
	seedConsentLedger,
	readConsentLedger,
	cleanupConsentLedger,
	consentModel
} from './support';

export function registerConsent() {
	test('closing AI consent during target read cannot resurrect the consent or write', async ({
		page
	}) => {
		await loginAsOwner(page, test.info().title);
		const id = `owned-consent-close-${crypto.randomUUID()}`;
		await seedConsentLedger(page, id);
		await page.route('**/api/aichat?action=analyze', (route) =>
			route.fulfill({ json: consentModel(id) })
		);
		let release!: () => void;
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		let readStarted = false;
		let readFinished = false;
		let writes = 0;
		let hasFailure = false;
		let primaryFailure: unknown;
		await page.route('**/api/buku-kas?*', async (route) => {
			if (
				route.request().method() !== 'GET' ||
				new URL(route.request().url()).searchParams.get('id') !== id
			) {
				await route.continue();
				return;
			}
			const response = await route.fetch();
			readStarted = true;
			await hold;
			await route.fulfill({ response });
			readFinished = true;
		});
		page.on('request', (request) => {
			if (new URL(request.url()).pathname === '/api/buku-kas' && request.method() === 'PATCH')
				writes++;
		});
		try {
			await page.getByRole('button', { name: 'Buka AI Assistant' }).first().click();
			await page.getByPlaceholder('Ceritakan transaksi Anda...').fill('Tinjau lalu tutup');
			await page.getByRole('button', { name: 'Kirim pesan', exact: true }).click();
			await expect.poll(() => readStarted).toBe(true);
			await page.getByRole('button', { name: 'Tutup modal', exact: true }).click();
			release();
			await expect.poll(() => readFinished).toBe(true);
			await page.unrouteAll({ behavior: 'wait' });
			await page.getByRole('button', { name: 'Buka AI Assistant' }).first().click();
			await expect(page.getByTestId('ai-update-before')).toHaveCount(0);
			await expect(
				page.getByRole('button', { name: 'Terapkan Rekomendasi', exact: true })
			).toHaveCount(0);
			expect(writes).toBe(0);
			expect(await readConsentLedger(page, id)).toMatchObject({
				revision: 0,
				nominal: 10000,
				deskripsi: 'Sebelum consent'
			});
		} catch (error) {
			hasFailure = true;
			primaryFailure = error;
		} finally {
			release();
			const [cleanup] = await Promise.allSettled([cleanupConsentLedger(page, id)]);
			if (!hasFailure && cleanup.status === 'rejected') {
				hasFailure = true;
				primaryFailure = cleanup.reason;
			}
		}
		if (hasFailure) throw primaryFailure;
	});
}
