import { expect, type BrowserContext, type Page } from '@playwright/test';
import { readUatPassword } from '../helpers';

export async function selectMockKioskBranch(context: BrowserContext, branch: string) {
	await context.addInitScript((selectedBranch) => {
		if (!localStorage.getItem('selectedBranch'))
			localStorage.setItem('selectedBranch', selectedBranch);
	}, branch);
}

export async function loginAs(page: Page, username: string) {
	await page.goto('/login');
	await expect(page.locator('form[data-hydrated="true"]')).toBeVisible({ timeout: 60_000 });
	await page.getByLabel('Pilih Cabang').selectOption('samarinda');
	await page.getByPlaceholder('Masukkan username').fill(username);
	await page.getByPlaceholder('Masukkan password').fill(readUatPassword());
	const loginResponse = page.waitForResponse(
		(response) =>
			response.url().endsWith('/api/veriflogin') && response.request().method() === 'POST'
	);
	await page.getByRole('button', { name: 'Masuk', exact: true }).click();
	const response = await loginResponse;
	expect(response.ok(), `Login UI gagal: ${response.status()} ${await response.text()}`).toBe(true);
	await expect(page).toHaveURL(/\/$/);
}

export async function cleanupTransaction(page: Page, transactionId: string) {
	const result = await page.evaluate(async (id) => {
		const csrfResponse = await fetch('/api/csrf');
		const csrf = (await csrfResponse.json()) as { token?: string };
		if (!csrfResponse.ok || !csrf.token) return { ok: false, status: csrfResponse.status };
		const response = await fetch(`/api/transaksi-kasir?transaction_id=${encodeURIComponent(id)}`, {
			method: 'DELETE',
			headers: { 'X-CSRF-Token': csrf.token }
		});
		return { ok: response.ok, status: response.status };
	}, transactionId);
	expect(result.ok, `Cleanup transaksi gagal: ${result.status}`).toBe(true);
}

export const auditScope = {
	branch: 'samarinda',
	userId: 'scoped-fixture',
	shiftStatus: { state: 'open', id: 'shift-fixture', openingCash: 0 }
};

export const key =
	'pos_kiosk_cart:' +
	JSON.stringify([auditScope.branch, auditScope.userId, auditScope.shiftStatus.id]);
