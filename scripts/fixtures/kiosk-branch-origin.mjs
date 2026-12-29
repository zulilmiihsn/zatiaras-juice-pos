import { randomBytes, createHmac } from 'node:crypto';
import { startBrowserOrigin, backendOptions, loginFromBrowser } from './kiosk-browser-origin.mjs';
import { chromium, expect } from '@playwright/test';

// Test-only gateway. No account, remote target, or production routing decisions.
export async function exerciseBranchOrigin({ backends, password, username, setQuota, verify }) {
	const secret = randomBytes(32);
	const signedRoute = (branch) =>
		branch + '.' + createHmac('sha256', secret).update(branch).digest('base64url');
	const unavailable = 'samarinda';
	const healthy = ['balikpapan', 'berau'];
	let quota = null;
	const { origin, errors, stop } = await startBrowserOrigin(async (createApp) => {
		const publicApp = await createApp();
		const apps = new Map();
		for (const branch of backends.keys()) apps.set(branch, await createApp());
		return async (request) => {
			const { pathname } = new URL(request.url);
			const login = request.method === 'POST' && pathname === '/api/veriflogin';
			if (request.method === 'GET' && ['/login', '/api/csrf'].includes(pathname))
				return publicApp.respond(request, { getClientAddress: () => '127.0.0.1' });
			const route = request.headers.get('cookie')?.match(/(?:^|;\s*)fixture_route=([^;]+)/)?.[1];
			const branch = login
				? (
						await request
							.clone()
							.json()
							.catch(() => null)
					)?.branch
				: route?.split('.')[0];
			const app = apps.get(branch);
			if (!app || (!login && route !== signedRoute(branch)))
				return new Response(null, { status: login ? 400 : 401 });
			const { db, bridge } = backends.get(branch);
			const result = await app.respond(
				request,
				backendOptions(branch, db, bridge, branch === unavailable ? quota : null)
			);
			if (!login || !result.ok || (await result.clone().json()).success !== true) return result;
			const response = new Response(result.body, result);
			response.headers.append(
				'Set-Cookie',
				'fixture_route=' + signedRoute(branch) + '; Path=/; HttpOnly; SameSite=Strict'
			);
			return response;
		};
	});

	let browser;
	try {
		browser = await chromium.launch();
		for (const fault of ['read', 'write', 'both']) {
			console.log(`branch-origin: injecting ${fault} quota failure in Samarinda`);
			quota = fault;
			await setQuota(unavailable, fault);
			const cold = await browser.newContext({ serviceWorkers: 'block' });
			try {
				const csrf = await cold.request.get(origin + '/api/csrf', { timeout: 8000 });
				const headers = { origin, 'x-csrf-token': (await csrf.json()).token };
				const auth = (branch) =>
					cold.request.post(origin + '/api/veriflogin', {
						headers,
						timeout: 10000,
						data: { branch, username, password }
					});
				expect((await auth('invalid')).status()).toBe(400);
				expect((await auth(unavailable)).status()).toBe(503);
				expect((await cold.cookies()).some(({ name }) => name === 'fixture_route')).toBe(false);
				await cold.addCookies([
					{ name: 'fixture_route', value: 'balikpapan.invalid', url: origin }
				]);
				expect((await cold.request.get(origin + '/api/pos/kiosk')).status()).toBe(401);
			} finally {
				await cold.close();
			}
			await Promise.all(
				healthy.map(async (branch) => {
					const context = await browser.newContext({ serviceWorkers: 'block' });
					try {
						await context.addInitScript(() => {
							window.print = () => document.body.setAttribute('data-print-called', 'true');
						});
						const page = await context.newPage();
						await loginFromBrowser(page, origin, { branch, username, password });
						await expect(page).toHaveURL(origin + '/pos');
						const nav = page.getByRole('navigation', { name: 'Navigasi utama' });
						await expect(nav).toBeVisible();
						await expect(page.getByLabel('PIN toko')).toHaveCount(0);
						await expect(page.getByRole('link', { name: 'Periksa pembayaran' })).toHaveCount(0);
						await nav.getByRole('link', { name: 'Beranda', exact: true }).click();
						await expect(page).toHaveURL(origin + '/');
						await page.getByRole('button', { name: /Kios Tutup/ }).click();
						const verification = page.getByRole('dialog', { name: 'Verifikasi Aksi' });
						const shiftModal = page.getByRole('dialog', { name: 'Modal status sesi toko' });
						await expect(verification).toBeVisible();
						await page.keyboard.type('0000');
						await expect(verification.getByText('PIN salah', { exact: true })).toBeVisible();
						await expect(shiftModal).toBeHidden();
						await page.keyboard.type('9876');
						await expect(shiftModal).toBeVisible();
						await expect(shiftModal.getByRole('button', { name: 'Lupa PIN?' })).toHaveCount(0);
						await expect(shiftModal.getByLabel('PIN toko')).toHaveCount(0);
						await shiftModal.locator('#modal-kas-input').fill('100000');
						await shiftModal.getByRole('button', { name: 'Buka Toko Sekarang' }).click();
						await expect(page.getByRole('button', { name: /Kios Buka/ })).toBeVisible();
						const observer = await browser.newContext({ serviceWorkers: 'block' });
						try {
							const otherPage = await observer.newPage();
							await loginFromBrowser(otherPage, origin, { branch, username, password });
							await otherPage
								.getByRole('navigation', { name: 'Navigasi utama' })
								.getByRole('link', { name: 'Beranda', exact: true })
								.click();
							await expect(otherPage.getByRole('button', { name: /Kios Buka/ })).toBeVisible();
						} finally {
							await observer.close();
						}
						await nav.getByRole('link', { name: 'Kasir', exact: true }).click();
						await expect(page).toHaveURL(origin + '/pos');
						await page.getByRole('button', { name: /(?:Pilih|Tambah) Jus/ }).click();
						await page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();
						await page.getByRole('button', { name: /^Bayar Rp/ }).click();
						await page.getByLabel('Nama Pelanggan').fill('Pembeli uji');
						await page.getByRole('button', { name: 'Tunai', exact: true }).click();
						await page.getByRole('button', { name: 'Konfirmasi & Proses Transaksi' }).click();
						await page.getByPlaceholder('0', { exact: true }).fill('10000');
						await page.getByRole('button', { name: 'Selesai', exact: true }).click();
						const receipt = page.getByRole('dialog', { name: 'Transaksi Berhasil' });
						await expect(receipt).toContainText('Rp 10.000');
						await expect(receipt.getByRole('button', { name: 'Cetak Struk' })).toBeVisible();
						await receipt.getByRole('button', { name: 'Kembali ke Kasir' }).click();
						await nav.getByRole('link', { name: 'Beranda', exact: true }).click();
						await page.getByRole('button', { name: /Kios Buka/ }).click();
						if (await verification.isVisible()) await page.keyboard.type('9876');
						await expect(shiftModal).toBeVisible();
						await expect(shiftModal.getByLabel('PIN toko')).toHaveCount(0);
						await shiftModal.getByRole('button', { name: 'Konfirmasi & Tutup Toko' }).click();
						await expect(page.getByRole('button', { name: /Kios Tutup/ })).toBeVisible();
					} finally {
						await context.close();
					}
				})
			);
			await verify(healthy);
			console.log(`branch-origin: verified healthy branches with Samarinda ${fault} quota failure`);
		}
		expect(errors).toEqual([]);
	} finally {
		try {
			await browser?.close();
		} finally {
			await stop();
		}
	}
}
