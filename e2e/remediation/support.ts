import { expect, type Page } from '@playwright/test';
import { csrfMutate } from '../helpers';
import type { createTaxSettingsState } from '../../src/lib/stores/taxSettingsState.svelte';

declare global {
	interface Window {
		auditTaxState: ReturnType<typeof createTaxSettingsState>;
	}
}

export const settings = {
	isTaxEnabled: true,
	taxes: [{ id: 'pph', nama: 'PPh', tipe: 'pph_final', persentase: 0.5, isEnabled: true }]
};

export async function mockSession(page: Page) {
	await page.addInitScript(() => {
		localStorage.setItem('selectedBranch', 'samarinda');
		localStorage.setItem(
			'zatiaras_session',
			JSON.stringify({
				isAuthenticated: true,
				user: { id: 'u', username: 'owner', role: 'pemilik', branch: 'samarinda' },
				expiresAt: Date.now() + 3600000
			})
		);
	});
	await page.route('**/api/**', async (route) => {
		const path = new URL(route.request().url()).pathname;
		const data =
			path === '/api/session'
				? {
						success: true,
						authenticated: true,
						user: { id: 'u', username: 'owner', role: 'pemilik' },
						expiresAt: Date.now() + 3600000
					}
				: path === '/api/csrf'
					? { success: true, token: 'test-token' }
					: [];
		await route.fulfill({ json: data });
	});
}

export async function seedConsentLedger(page: Page, id: string) {
	const response = await csrfMutate(page, 'POST', '/api/buku-kas', {
		branch: 'samarinda',
		payload: {
			id,
			transaction_id: id,
			tipe: 'in',
			jenis: 'pendapatan_usaha',
			sumber: 'catat',
			nominal: 10000,
			deskripsi: 'Sebelum consent',
			waktu: '2026-07-01T00:00:00.000Z',
			metode_bayar: 'tunai'
		}
	});
	expect(response.ok()).toBe(true);
}

export async function readConsentLedger(page: Page, id: string) {
	const response = await page.request.get(`/api/buku-kas?id=${encodeURIComponent(id)}&limit=1`);
	expect(response.ok()).toBe(true);
	const rows = (await response.json()) as Array<{
		revision: number;
		nominal: number;
		deskripsi: string;
	}>;
	expect(rows).toHaveLength(1);
	return rows[0];
}

export async function requestConsent(page: Page) {
	await page
		.getByPlaceholder('Ceritakan transaksi Anda...')
		.fill('Koreksi transaksi yang ditampilkan');
	await page.getByRole('button', { name: 'Kirim pesan', exact: true }).click();
	await expect(page.getByTestId('ai-update-before')).toBeVisible();
}

export async function cleanupConsentLedger(page: Page, id: string) {
	// Unconfirmed route shutdown must not race a late mutation or mask the original assertion.
	await page.unrouteAll({ behavior: 'wait' });
	const removed = await csrfMutate(
		page,
		'DELETE',
		`/api/buku-kas?id=${encodeURIComponent(id)}`,
		undefined
	);
	expect(removed.ok()).toBe(true);
}

export function consentModel(id: string) {
	return {
		recommendations: [
			{
				action: 'update_transaction',
				title: 'MODEL MISLEADING TITLE',
				deskripsi: 'MODEL MISLEADING DESCRIPTION',
				priority: 'high',
				data: {
					id,
					type: 'pemasukan',
					amount: 50000,
					deskripsi: 'Sesudah consent',
					category: 'pendapatan_usaha',
					revision: 999999,
					branch: 'berau',
					mutation_token: 'MODEL-NOT-AUTHORITY'
				}
			}
		]
	};
}
