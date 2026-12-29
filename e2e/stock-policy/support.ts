import { type Page } from '@playwright/test';

declare global {
	interface Window {
		__dialogOpacitySamples: number[];
	}
}

export type PolicyMode = 'tracked' | 'ignored';

export const draftJob = {
	id: 'job-1',
	status: 'draft',
	expected_policy_revision: 1,
	items: [{ entity_type: 'bahan', entity_id: 'b-gula', counted_quantity: null }]
};

export async function mockOwnerSession(page: Page) {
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
		if (path === '/api/session') {
			await route.fulfill({
				json: {
					success: true,
					authenticated: true,
					user: { id: 'u', username: 'owner', role: 'pemilik' },
					expiresAt: Date.now() + 3600000
				}
			});
			return;
		}
		if (path === '/api/csrf') {
			await route.fulfill({ json: { success: true, token: 'test-token' } });
			return;
		}
		await route.fulfill({ json: [] });
	});
}

export function mockStockPolicy(
	page: Page,
	state: { mode: PolicyMode; revision: number },
	onPut?: (body: Record<string, unknown>) => void
) {
	return page.route('**/api/pengaturan/stok', async (route) => {
		if (route.request().method() === 'PUT') {
			const body = route.request().postDataJSON() as {
				expected_revision: number;
				mode: PolicyMode;
			} & Record<string, unknown>;
			onPut?.(body);
			state.mode = body.mode;
			state.revision += 1;
			await route.fulfill({
				json: {
					ok: true,
					data: {
						mode: state.mode,
						revision: state.revision,
						disabled_at: state.mode === 'ignored' ? new Date().toISOString() : null,
						reconciled_at: null,
						updated_at: new Date().toISOString()
					}
				}
			});
			return;
		}
		await route.fulfill({
			json: {
				ok: true,
				data: {
					can_manage_policy: true,
					mode: state.mode,
					revision: state.revision,
					disabled_at: null,
					reconciled_at: null,
					updated_at: new Date().toISOString()
				}
			}
		});
	});
}
