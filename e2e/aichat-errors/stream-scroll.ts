import { expect, test } from '@playwright/test';
import { loginAsOwner, prepareBackgroundScrollProbe } from '../helpers';
import { expectBackgroundUnmoved, installReportStreamFixture } from './support';

export function registerStreamScroll() {
	for (const viewport of [
		{ width: 1280, height: 800 },
		{ width: 390, height: 844 }
	]) {
		test(`active AI stream contains wheel gestures with an explicit document scroller at ${viewport.width}px`, async ({
			page
		}) => {
			await page.setViewportSize(viewport);
			await installReportStreamFixture(page, 'Awal jawaban.');
			await loginAsOwner(page, test.info().title);
			await page
				.getByRole('navigation', { name: 'Navigasi utama' })
				.getByRole('link', { name: 'Laporan', exact: true })
				.click();
			await expect(page).toHaveURL(/\/laporan$/);
			await prepareBackgroundScrollProbe(page);
			await page.getByRole('button', { name: 'Buka Asisten AI', exact: true }).click();
			const dialog = page.getByRole('dialog', { name: 'Asisten AI Zatiaras', exact: true });
			const input = dialog.getByPlaceholder('Ketik pertanyaan untuk asisten AI...');
			await input.fill('Analisis sambil membaca');
			await input.press('Enter');
			await expect(dialog.getByText('Awal jawaban.', { exact: true })).toBeVisible();
			const chat = dialog.locator('div.overflow-y-auto');
			const stop = dialog.getByRole('button', { name: 'Hentikan respons AI' });
			await expect(stop).toBeVisible();
			await chat.hover();
			await page.mouse.wheel(0, 400);
			await page.evaluate(
				() =>
					new Promise<void>((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
					)
			);
			await expectBackgroundUnmoved(page);
			await page.evaluate(() => {
				const fixture = window as Window & {
					aiStream?: ReadableStreamDefaultController<Uint8Array>;
					streamFrame?: number;
					streamTicks?: number;
				};
				fixture.streamTicks = 0;
				const pump = () => {
					fixture.aiStream?.enqueue(
						new TextEncoder().encode(
							`data: ${JSON.stringify({ type: 'token', text: '\n\nBagian jawaban terus bertambah.' })}\n\n`
						)
					);
					fixture.streamTicks = (fixture.streamTicks ?? 0) + 1;
					fixture.streamFrame = requestAnimationFrame(pump);
				};
				fixture.aiStream?.enqueue(
					new TextEncoder().encode(
						`data: ${JSON.stringify({ type: 'token', text: '\n\nIsi jawaban panjang.'.repeat(40) })}\n\n`
					)
				);
				fixture.streamFrame = requestAnimationFrame(pump);
			});
			await expect
				.poll(() => chat.evaluate((node) => node.scrollHeight - node.clientHeight))
				.toBeGreaterThan(400);
			await chat.hover();
			await page.mouse.wheel(0, -300);
			await expect
				.poll(() => chat.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop))
				.toBeGreaterThan(100);
			await expect(stop).toBeVisible();
			await expectBackgroundUnmoved(page);
			await page.evaluate(() => {
				const fixture = window as Window & {
					aiStream?: ReadableStreamDefaultController<Uint8Array>;
					streamFrame?: number;
				};
				if (fixture.streamFrame !== undefined) cancelAnimationFrame(fixture.streamFrame);
				fixture.aiStream?.enqueue(new TextEncoder().encode('data: {"type":"done"}\n\n'));
				fixture.aiStream?.close();
			});
			await expect(stop).toHaveCount(0);
			await dialog.getByRole('button', { name: 'Tutup Asisten AI' }).click();
			await expect(dialog).toHaveCount(0);
			expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflowY)).toBe(
				'auto'
			);
			await page.mouse.move(5, 5);
			await page.mouse.wheel(0, 400);
			await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(300);
		});

		test(`AI streaming preserves manual scroll at ${viewport.width}px`, async ({ page }) => {
			await page.setViewportSize(viewport);
			await installReportStreamFixture(page);
			await loginAsOwner(page, test.info().title);
			await page
				.getByRole('navigation', { name: 'Navigasi utama' })
				.getByRole('link', { name: 'Laporan', exact: true })
				.click();
			await expect(page).toHaveURL(/\/laporan$/);
			await page.getByRole('button', { name: 'Buka Asisten AI', exact: true }).click();
			const dialog = page.getByRole('dialog', { name: 'Asisten AI Zatiaras', exact: true });
			const input = dialog.getByPlaceholder('Ketik pertanyaan untuk asisten AI...');
			await input.fill('Analisis penjualan toko');
			await input.press('Enter');
			await expect(dialog.getByRole('button', { name: 'Hentikan respons AI' })).toBeVisible();

			const chat = dialog.locator('div.overflow-y-auto');
			const distanceFromBottom = () =>
				chat.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop);
			async function emit(type: 'token' | 'done' | 'error', text = '') {
				await page.evaluate(
					({ type, text }) => {
						const controller = (
							window as Window & { aiStream?: ReadableStreamDefaultController<Uint8Array> }
						).aiStream;
						if (!controller) throw new Error('AI stream fixture is not ready');
						controller.enqueue(
							new TextEncoder().encode(`data: ${JSON.stringify({ type, text, error: text })}\n\n`)
						);
						if (type === 'done') controller.close();
					},
					{ type, text }
				);
				// Wait for rendering and the scroll callback, without timing-dependent sleeps.
				await page.evaluate(
					() =>
						new Promise<void>((resolve) =>
							requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
						)
				);
			}

			await emit('token', 'Penjualan toko stabil.\n\n'.repeat(40));
			await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2);
			await emit('token', 'Tambahan analisis.\n\n'.repeat(5));
			await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2);

			await chat.hover();
			await page.mouse.wheel(0, -300);
			await expect.poll(distanceFromBottom).toBeGreaterThan(100);
			const readingPosition = await chat.evaluate((node) => node.scrollTop);
			await emit('token', 'Jawaban terus bertambah.\n\n'.repeat(5));
			expect(await chat.evaluate((node) => node.scrollTop)).toBeCloseTo(readingPosition, 0);
			await emit('token', 'Bagian berikutnya.\n\n'.repeat(5));
			expect(await chat.evaluate((node) => node.scrollTop)).toBeCloseTo(readingPosition, 0);

			await chat.evaluate((node) => {
				node.scrollTop = node.scrollHeight;
			});
			await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2);
			await emit('token', 'Melanjutkan analisis terbaru.\n\n'.repeat(5));
			await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2);

			await chat.evaluate((node) => {
				node.scrollTop -= 12;
			});
			await expect.poll(distanceFromBottom).toBeGreaterThan(2);
			const nearBottomPosition = await chat.evaluate((node) => node.scrollTop);
			await emit('token', 'Pengguna membaca baris sebelumnya.\n\n');
			expect(await chat.evaluate((node) => node.scrollTop)).toBeCloseTo(nearBottomPosition, 0);

			await page.mouse.wheel(0, -300);
			await expect.poll(distanceFromBottom).toBeGreaterThan(100);
			const finalPosition = await chat.evaluate((node) => node.scrollTop);
			await emit('error', 'Data tambahan tidak tersedia');
			expect(await chat.evaluate((node) => node.scrollTop)).toBeCloseTo(finalPosition, 0);
			await emit('done');
			await expect(dialog.getByRole('button', { name: 'Hentikan respons AI' })).toHaveCount(0);
			expect(await chat.evaluate((node) => node.scrollTop)).toBeCloseTo(finalPosition, 0);

			await input.fill('Lanjutkan analisis');
			await input.press('Enter');
			await expect(dialog.getByRole('button', { name: 'Hentikan respons AI' })).toBeVisible();
			await emit('token', 'Jawaban untuk pertanyaan berikutnya.\n\n'.repeat(5));
			await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2);
			await emit('done');
		});

		test(`AI scroll boundaries do not scroll reports at ${viewport.width}px`, async ({ page }) => {
			await page.setViewportSize(viewport);
			await loginAsOwner(page, test.info().title);
			await page
				.getByRole('navigation', { name: 'Navigasi utama' })
				.getByRole('link', { name: 'Laporan', exact: true })
				.click();
			await expect(page).toHaveURL(/\/laporan$/);
			// A long report with room to scroll in either direction exposes chaining at both edges.
			await prepareBackgroundScrollProbe(page);
			await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(300);
			await page.getByRole('button', { name: 'Buka Asisten AI', exact: true }).click();
			const dialog = page.getByRole('dialog', { name: 'Asisten AI Zatiaras', exact: true });
			const chat = dialog.locator('div.overflow-y-auto');
			const input = dialog.getByPlaceholder('Ketik pertanyaan untuk asisten AI...');
			await expect(input).toBeVisible();
			await page.route('**/api/aichat', (route) =>
				route.fulfill({ json: { success: true, answer: 'Penjualan toko stabil.\n\n'.repeat(50) } })
			);
			await input.fill('Analisis penjualan toko');
			await input.press('Enter');
			await expect(chat.getByText('Penjualan toko stabil.', { exact: true })).toHaveCount(50);
			await expect(dialog.getByRole('button', { name: 'Hentikan respons AI' })).toHaveCount(0);
			await expect
				.poll(() => chat.evaluate((node) => node.scrollHeight - node.clientHeight))
				.toBeGreaterThan(100);

			for (const delta of [-400, 400]) {
				await chat.evaluate((node, delta) => {
					node.scrollTop = delta < 0 ? 0 : node.scrollHeight;
				}, delta);
				await chat.hover();
				await page.mouse.wheel(0, delta);
				await page.evaluate(
					() =>
						new Promise<void>((resolve) =>
							requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
						)
				);
				await expectBackgroundUnmoved(page);
			}

			await dialog.getByRole('heading', { name: 'Asisten AI Zatiaras' }).hover();
			await page.mouse.wheel(0, 400);
			await page.evaluate(
				() =>
					new Promise<void>((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
					)
			);
			await expectBackgroundUnmoved(page);
			await dialog.getByRole('button', { name: 'Tutup Asisten AI' }).click();
			await expect(dialog).toHaveCount(0);
			await expectBackgroundUnmoved(page);
			await page.mouse.move(10, viewport.height / 2);
			await page.mouse.wheel(0, 400);
			await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(300);
		});
	}
}
