import { expect, type Locator, type Page } from '@playwright/test';
import { backgroundScrollProbe, prepareBackgroundScrollProbe } from '../helpers';

export async function dialogContainsFocus(page: Page, dialogName: string): Promise<boolean> {
	return page.evaluate((name) => {
		const dialog = document.querySelector(`[role="dialog"][aria-label="${name}"]`);
		return !!dialog && dialog.contains(document.activeElement);
	}, dialogName);
}

export async function focusedLabel(page: Page): Promise<string> {
	return page.evaluate(() => (document.activeElement as HTMLElement)?.textContent?.trim() ?? '');
}

export async function prepareScrollableBackground(page: Page) {
	// Room above and below the viewport exposes scroll chaining in either direction.
	await prepareBackgroundScrollProbe(page);
	await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(300);
}

export async function expectBackgroundUnmoved(page: Page) {
	const probe = await backgroundScrollProbe(page);
	expect(probe.actual).toBeCloseTo(probe.expected, 0);
}

export async function wheelAndSettle(page: Page, delta: number) {
	await page.mouse.wheel(0, delta);
	await page.evaluate(
		() =>
			new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
			)
	);
}

export async function expectWheelContained(page: Page, target: Locator, delta: number) {
	await target.hover();
	await wheelAndSettle(page, delta);
	await expectBackgroundUnmoved(page);
}

export async function expectBackgroundRestored(page: Page, dialog: Locator) {
	const origin = await backgroundScrollProbe(page);
	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);
	expect(await page.evaluate(() => window.scrollY)).toBe(origin.y);
	await expectBackgroundUnmoved(page);
	await page.mouse.move(5, 5);
	await page.mouse.wheel(0, 400);
	await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(origin.y);
}
