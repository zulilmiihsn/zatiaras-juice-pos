import { test, expect } from '@playwright/test';
import { gotoHydrated } from '../helpers';
import { mockOwnerSession, mockStockPolicy } from './support';

export function registerDraftConflicts() {
	test('ignored mode keeps Kasir centered while replacing Stok in bottom navigation', async ({
		page
	}) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'ignored', revision: 1 });
		await page.setViewportSize({ width: 390, height: 844 });
		await gotoHydrated(page, '/', 'text=Monitoring Stok Dijeda');
		const nav = page.locator('nav').last();
		await expect(nav.getByRole('link', { name: 'Stok' })).toHaveCount(0);
		for (const width of [390, 700]) {
			await page.setViewportSize({ width, height: 844 });
			const navBox = await nav.boundingBox();
			const kasirBox = await nav.getByRole('link', { name: 'Kasir' }).boundingBox();
			expect(navBox).not.toBeNull();
			expect(kasirBox).not.toBeNull();
			// Toleransi 2px untuk pembulatan subpixel antar viewport/browser.
			expect(
				Math.abs(kasirBox!.x + kasirBox!.width / 2 - (navBox!.x + navBox!.width / 2))
			).toBeLessThanOrEqual(2);
		}
		await expect(nav.getByRole('link', { name: 'Pengaturan' })).toHaveCount(0);
		await expect(nav.getByRole('link', { name: 'Antrean' })).toBeVisible();
		await expect(nav.getByRole('link')).toHaveCount(5);
		await expect(nav.getByRole('link').nth(0)).toHaveAttribute('aria-label', 'Beranda');
		await expect(nav.getByRole('link').nth(1)).toHaveAttribute('aria-label', 'Catat');
		await expect(nav.getByRole('link').nth(2)).toHaveAttribute('aria-label', 'Kasir');
		await expect(nav.getByRole('link').nth(3)).toHaveAttribute('aria-label', 'Antrean');
		await expect(nav.getByRole('link').nth(4)).toHaveAttribute('aria-label', 'Laporan');
	});

	test('ignored mode keeps Pengaturan in the sidebar and drops the Beranda shortcut on md+', async ({
		page
	}) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'ignored', revision: 1 });
		await page.setViewportSize({ width: 1024, height: 800 });
		await gotoHydrated(page, '/', 'text=Pendapatan Hari Ini');
		const nav = page.getByRole('navigation', { name: 'Navigasi utama' });
		// Stok menghilang hanya setelah kebijakan stok "ignored" dimuat; expect menunggu itu.
		await expect(nav.getByRole('link', { name: 'Stok' })).toHaveCount(0);
		await expect(nav.getByRole('link', { name: 'Pengaturan' })).toBeVisible();
		await expect(nav.getByRole('link').last()).toHaveAttribute('aria-label', 'Pengaturan');
		await expect(page.getByRole('link', { name: 'Pengaturan' })).toHaveCount(1);

		// HP: bilah bawah tanpa Pengaturan, jalurnya kembali lewat tombol di Beranda.
		await page.setViewportSize({ width: 390, height: 844 });
		await expect(nav.getByRole('link', { name: 'Pengaturan' })).toHaveCount(0);
		await expect(page.getByRole('link', { name: 'Pengaturan' })).toHaveCount(1);
	});

	test('tracked mode keeps Stok in the navigation', async ({ page }) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'tracked', revision: 0 });
		await gotoHydrated(page, '/', 'text=Pendapatan Hari Ini');
		await expect(page.getByRole('main', { name: 'Dashboard', exact: true })).toBeVisible();
		const nav = page.getByRole('navigation', { name: 'Navigasi utama', exact: true });
		await expect(nav.getByRole('link', { name: 'Stok' })).toBeVisible();
		await expect(nav.getByRole('link', { name: 'Antrean' })).toBeVisible();
		await expect(nav.getByRole('link', { name: 'Pengaturan' })).toBeVisible();
		await expect(nav.getByRole('link')).toHaveCount(7);
		await expect(nav.getByRole('link').nth(0)).toHaveAttribute('aria-label', 'Beranda');
		await expect(nav.getByRole('link').nth(1)).toHaveAttribute('aria-label', 'Catat');
		await expect(nav.getByRole('link').nth(2)).toHaveAttribute('aria-label', 'Antrean');
		await expect(nav.getByRole('link').nth(3)).toHaveAttribute('aria-label', 'Kasir');
		await expect(nav.getByRole('link').nth(4)).toHaveAttribute('aria-label', 'Stok');
		await expect(nav.getByRole('link').nth(5)).toHaveAttribute('aria-label', 'Laporan');
		await expect(nav.getByRole('link').nth(6)).toHaveAttribute('aria-label', 'Pengaturan');
		// 767px = bilah bawah terlebar sebelum breakpoint md beralih ke rel samping.
		for (const width of [320, 360, 390, 767]) {
			await page.setViewportSize({ width, height: 844 });
			await page.evaluate(
				() =>
					new Promise<void>((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
					)
			);
			const metrics = await nav.evaluate((nav) => {
				const items = Array.from(nav.querySelectorAll('a')).map((link) => {
					const rect = link.getBoundingClientRect();
					return {
						label: link.getAttribute('aria-label'),
						left: rect.left,
						right: rect.right,
						width: rect.width,
						height: rect.height
					};
				});
				const hero = items.find((item) => item.label === 'Kasir');
				return {
					documentWidth: document.documentElement.scrollWidth,
					centerOffset: hero
						? Math.abs(hero.left + hero.width / 2 - window.innerWidth / 2)
						: Number.POSITIVE_INFINITY,
					minimumTargetWidth: Math.min(...items.map((item) => item.width)),
					minimumTargetHeight: Math.min(...items.map((item) => item.height)),
					items,
					overlaps: items.some(
						(item, index) => index > 0 && item.left < items[index - 1].right - 0.1
					),
					settingsLabel: nav
						.querySelector('a[aria-label="Pengaturan"]')
						?.querySelector('span')
						?.innerText.trim()
				};
			});
			expect(metrics.documentWidth).toBe(width);
			expect(metrics.centerOffset).toBeLessThanOrEqual(2);
			expect(
				metrics.minimumTargetWidth,
				`${width}px nav links: ${JSON.stringify(metrics.items)}`
			).toBeGreaterThanOrEqual(44);
			expect(metrics.minimumTargetHeight).toBeGreaterThanOrEqual(44);
			expect(metrics.overlaps).toBe(false);
			expect(metrics.settingsLabel).toBe(width < 420 ? 'Atur' : 'Pengaturan');
		}
	});

	test('tablet and desktop use a full-height left sidebar that never covers page content', async ({
		page
	}) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'tracked', revision: 0 });
		await gotoHydrated(page, '/', 'text=Buka Kasir');
		const nav = page.getByRole('navigation', { name: 'Navigasi utama' });
		const labels = ['Beranda', 'Catat', 'Antrean', 'Kasir', 'Stok', 'Laporan', 'Pengaturan'];
		for (const width of [768, 1024, 1440]) {
			await page.setViewportSize({ width, height: 800 });
			await page.evaluate(
				() =>
					new Promise<void>((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
					)
			);
			const metrics = await page.evaluate(() => {
				const nav = document.querySelector('nav[aria-label="Navigasi utama"]');
				if (!nav) throw new Error('Side navigation is missing');
				const navRect = nav.getBoundingClientRect();
				const content = nav.parentElement?.firstElementChild;
				if (!content) throw new Error('Page content is missing');
				const items = Array.from(nav.querySelectorAll('a')).map((link) => {
					const rect = link.getBoundingClientRect();
					return { label: link.getAttribute('aria-label'), top: rect.top, bottom: rect.bottom };
				});
				return {
					documentWidth: document.documentElement.scrollWidth,
					position: getComputedStyle(nav).position,
					navLeft: navRect.left,
					navRight: navRect.right,
					navTop: navRect.top,
					navBottom: navRect.bottom,
					contentLeft: content.getBoundingClientRect().left,
					contentPaddingLeft: parseFloat(getComputedStyle(content).paddingLeft),
					labels: items.map((item) => item.label),
					stacked: items.every(
						(item, index) => index === 0 || item.top >= items[index - 1].bottom - 0.1
					)
				};
			});
			expect(metrics.documentWidth).toBe(width);
			expect(metrics.position).toBe('fixed');
			expect(metrics.labels).toEqual(labels);
			expect(metrics.stacked, `${width}px items must stack vertically`).toBe(true);
			expect(metrics.navLeft).toBe(0);
			expect(metrics.navTop).toBe(0);
			expect(metrics.navBottom).toBe(800);
			expect(
				metrics.contentPaddingLeft,
				`${width}px content must start right of the sidebar`
			).toBeGreaterThanOrEqual(metrics.navRight);
			for (const label of labels) {
				await expect(nav.getByRole('link', { name: label })).toBeVisible();
			}
		}
		await expect(nav.getByRole('link', { name: 'Beranda' })).toHaveAttribute(
			'aria-current',
			'page'
		);
	});

	test('sidebar scrolls inside itself when the viewport is shorter than its items', async ({
		page
	}) => {
		await mockOwnerSession(page);
		await mockStockPolicy(page, { mode: 'tracked', revision: 0 });
		await page.setViewportSize({ width: 800, height: 360 });
		await gotoHydrated(page, '/', 'text=Buka Kasir');
		const nav = page.getByRole('navigation', { name: 'Navigasi utama' });
		const box = await nav.boundingBox();
		expect(box).not.toBeNull();
		expect(box!.y).toBeGreaterThanOrEqual(0);
		expect(box!.y + box!.height).toBeLessThanOrEqual(360);
		await nav.getByRole('link', { name: 'Pengaturan' }).scrollIntoViewIfNeeded();
		await expect(nav.getByRole('link', { name: 'Pengaturan' })).toBeInViewport();
	});
}
