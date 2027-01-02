import { expect, test } from '@playwright/test';
import { loginAsOwner } from '../helpers';
import { selectMockKioskBranch, loginAs, cleanupTransaction, auditScope, key } from './support';

export function registerCheckoutQueue() {
	test('cashier status is accessible via dedicated card in owner settings', async ({ page }) => {
		await page.setViewportSize({ width: 320, height: 740 });
		await loginAsOwner(page);
		await page.goto('/pengaturan');
		await expect(page.getByText('Mode cadangan kasir', { exact: true })).toHaveCount(0);
		await expect(page.getByText('Status dan Sinkron Kasir', { exact: true })).toHaveCount(0);
		await page.getByRole('link', { name: 'Kelola usaha' }).click();
		const card = page.getByRole('link', { name: /Status dan Sinkron Kasir/ });
		await expect(card).toBeVisible();
		await card.click();
		await expect(page).toHaveURL(/\/pengaturan\/pemilik\/kasir$/, { timeout: 30_000 });
		await expect(page.getByRole('heading', { name: 'Kasir Cabang' })).toBeVisible();
		await expect(page.getByRole('button', { name: 'Perbarui katalog kasir' })).toHaveCount(0);
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
		).toBe(true);
	});

	test('owner dashboard opens and closes a managed shift without writing through legacy D1', async ({
		page
	}) => {
		test.setTimeout(90_000);
		const shiftId = 'kiosk-active';
		let shift = {
			state: 'open' as const,
			id: shiftId,
			openingCash: 12000,
			salesSummary: { cashSales: 5000, nonCashSales: 0, expectedCash: 17000, saleCount: 1 }
		};
		let active = true;
		let legacyWrites = 0;
		let expectedPin = '9876';
		const opens: Array<{ id: string; openingCash: number }> = [];
		await page.route('**/api/sesi-toko?*', async (route) => {
			const request = route.request();
			const method = request.method();
			if (new URL(request.url()).searchParams.get('control') !== '1') {
				if (method === 'GET') return route.continue();
				legacyWrites++;
				return route.fulfill({ status: 409 });
			}
			if (method === 'GET')
				return route.fulfill({
					json: { source: 'kiosk', pinRequired: true, shift: active ? shift : { state: 'closed' } }
				});
			if (method === 'PUT') {
				const body = request.postDataJSON() as { password?: string; newPin?: string };
				if (body.password !== 'Owner-fixture-password')
					return route.fulfill({
						status: 403,
						json: { message: 'Password akun pemilik tidak cocok.' }
					});
				expect(body.newPin).toBe('6825');
				expectedPin = '6825';
				return route.fulfill({ json: { ok: true } });
			}
			const input = request.postDataJSON() as { id: string; pin?: string; openingCash: number };
			if (input.pin !== expectedPin)
				return route.fulfill({ status: 403, json: { message: 'Periksa PIN toko.' } });
			if (method === 'PATCH') {
				expect(input.id).toBe(shiftId);
				active = false;
				return route.fulfill({ json: { ok: true, status: 'closed' } });
			}
			opens.push({ id: input.id, openingCash: input.openingCash });
			if (opens.length === 1)
				return route.fulfill({ status: 503, json: { message: 'Hasil belum terkonfirmasi.' } });
			shift = {
				...shift,
				id: input.id,
				openingCash: input.openingCash,
				salesSummary: {
					cashSales: 0,
					nonCashSales: 0,
					expectedCash: input.openingCash,
					saleCount: 0
				}
			};
			active = true;
			return route.fulfill({ json: { ok: true, status: 'opened' } });
		});
		await page.route('**/api/sesi-toko', (route) => {
			if (route.request().method() === 'GET') return route.continue();
			legacyWrites++;
			return route.fulfill({ status: 409 });
		});
		await loginAsOwner(page);
		await page.getByRole('button', { name: /Tutup Sesi/ }).click();
		const dialog = page.getByRole('dialog', { name: 'Modal status sesi toko' });
		await expect(dialog.getByText('Estimasi kas kios')).toBeVisible();
		await expect(dialog.getByText('Rp 17.000')).toBeVisible();
		await dialog.getByLabel('PIN toko').fill('0000');
		await dialog.getByRole('button', { name: 'Konfirmasi & Tutup Toko' }).click();
		await expect(dialog.getByRole('alert')).toHaveText('Periksa PIN toko.');
		await dialog.getByRole('button', { name: 'Lupa PIN?' }).click();
		await expect(dialog.getByRole('button', { name: 'Konfirmasi & Tutup Toko' })).toBeDisabled();
		await dialog.getByLabel('Password akun pemilik').fill('Owner-fixture-password');
		await dialog.getByLabel('PIN buka/tutup baru').fill('6825');
		await dialog.getByRole('button', { name: 'Reset PIN' }).click();
		await expect(dialog.getByText('PIN baru siap dipakai.')).toBeVisible();
		expect(active).toBe(true);
		await expect(dialog.getByLabel('PIN toko')).toHaveValue('6825');
		await dialog.getByRole('button', { name: 'Konfirmasi & Tutup Toko' }).click();
		await expect(dialog).toBeHidden();
		await page.getByRole('button', { name: /Buka Sesi/ }).click();
		await dialog.getByLabel('Modal Awal Kas').fill('12000');
		await dialog.getByLabel('PIN toko').fill('6825');
		const open = dialog.getByRole('button', { name: 'Buka Toko Sekarang' });
		await open.click();
		await expect(dialog.getByRole('alert')).toHaveText('Hasil belum terkonfirmasi.');
		await open.click();
		await expect(dialog).toBeHidden();
		await expect(page.getByRole('button', { name: /Tutup Sesi/ })).toBeVisible();
		expect(opens).toHaveLength(2);
		expect(opens[0]).toEqual(opens[1]);
		expect(legacyWrites).toBe(0);
	});

	for (const outage of ['offline', 'D1 quota at quote', 'D1 quota at commit'] as const) {
		test(`${outage} QRIS checkout queues noncash and replays idempotently`, async ({
			page,
			context
		}) => {
			await loginAsOwner(page);
			let transactionId = '';
			try {
				await page.goto('/pos');
				const product = page.getByRole('button', { name: /(?:Pilih|Tambah) Es Teh UAT/ });
				await expect(product).toBeVisible({ timeout: 60_000 });
				await product.click();
				await page.getByRole('button', { name: 'Jumbo Rp 10.000', exact: true }).click();
				await page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();
				await page.getByRole('button', { name: /^Bayar Rp/ }).click();
				await expect(page).toHaveURL(/\/pos\/bayar$/);
				await page.getByLabel('Nama Pelanggan').fill('UAT QRIS Offline');
				if (outage === 'offline') await context.setOffline(true);
				else {
					const denied = { status: 503, headers: { 'x-pos-defer': 'd1-daily-limit' }, body: '{}' };
					await page.route('**/api/pos/transaction', (route) => route.fulfill(denied));
					if (outage === 'D1 quota at quote')
						await page.route('**/api/pos/quote', (route) => route.fulfill(denied));
				}
				await expect(page.getByRole('button', { name: 'QRIS', exact: true })).toBeEnabled();
				await page.getByRole('button', { name: 'QRIS', exact: true }).click();
				await page.getByRole('button', { name: 'Konfirmasi & Proses Transaksi' }).click();
				await expect(page.getByRole('dialog', { name: 'Periksa Pembayaran QRIS' })).toBeVisible();
				await page.getByRole('button', { name: 'Sudah Diperiksa' }).click();
				await expect(
					page.getByText('Tersimpan di perangkat dan menunggu sinkronisasi.')
				).toBeVisible();
				const queued = await page.evaluate(async () => {
					const path = '/src/lib/utils/offline.ts';
					const offline = await import(/* @vite-ignore */ path);
					return (await offline.getPendingTransactions()).find(
						(entry: { request?: { nama_pelanggan?: string } }) =>
							entry.request?.nama_pelanggan === 'UAT QRIS Offline'
					);
				});
				expect(queued?.request).toMatchObject({
					metode_bayar: 'non-tunai',
					mode: 'offline_replay',
					cash_received: 10000
				});
				expect(queued?.request?.idempotency_key).toBeTruthy();
				const responsePromise = page.waitForResponse(
					(response) =>
						response.url().endsWith('/api/pos/transaction') &&
						response.request().method() === 'POST',
					{ timeout: 60_000 }
				);
				if (outage === 'offline') await context.setOffline(false);
				else await page.unroute('**/api/pos/transaction');
				const response = await responsePromise;
				expect(response.ok(), await response.text()).toBe(true);
				const result = await response.json();
				transactionId = result.data?.transaction_id || '';
				expect(transactionId).toBeTruthy();
				expect(result.data?.receipt?.metode_bayar).toBe('non-tunai');
				const replay = await page.evaluate(async (request) => {
					const csrf = await (await fetch('/api/csrf')).json();
					const response = await fetch('/api/pos/transaction', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf.token },
						body: JSON.stringify(request)
					});
					return { status: response.status, body: await response.json() };
				}, queued.request);
				expect(replay.status).toBe(200);
				expect(replay.body.data?.transaction_id).toBe(transactionId);
				const invalidTokenStatus = await page.evaluate(async (request) => {
					const csrf = await (await fetch('/api/csrf')).json();
					const invalid = structuredClone(request);
					invalid.idempotency_key = crypto.randomUUID();
					delete invalid.quote_token;
					invalid.items[0].product_price_token = 'invalid';
					const response = await fetch('/api/pos/transaction', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf.token },
						body: JSON.stringify(invalid)
					});
					return response.status;
				}, queued.request);
				expect(invalidTokenStatus).toBe(400);
			} finally {
				await context.setOffline(false);
				if (transactionId) await cleanupTransaction(page, transactionId);
			}
		});
	}

	test('cashier quota recovery after closing the tab reconciles cash and QRIS', async ({
		page,
		context,
		browser
	}) => {
		const observer = await browser.newPage({ baseURL: test.info().project.use.baseURL });
		const ids = new Set<string>();
		try {
			await loginAsOwner(observer);
			const shift = await observer.evaluate(async () => {
				const rows = await (await fetch('/api/sesi-toko?is_active=1')).json();
				return rows.find((row: { is_active: boolean }) => row.is_active)?.id;
			});
			expect(shift).toBeTruthy();
			const summary = () =>
				observer.evaluate(async (id) => {
					const res = await fetch(`/api/sesi-toko?summary=1&id=${encodeURIComponent(id)}`);
					if (!res.ok) throw new Error(`summary ${res.status}`);
					return res.json();
				}, shift);
			const before = await summary();
			await loginAs(page, 'kasir');
			await context.route('**/api/pos/transaction', (route) =>
				route.fulfill({ status: 503, headers: { 'x-pos-defer': 'd1-daily-limit' }, body: '{}' })
			);
			for (const method of ['Tunai', 'QRIS']) {
				await page.goto('/pos');
				await page.getByRole('button', { name: /(?:Pilih|Tambah) Es Teh UAT/ }).click();
				await page.getByRole('button', { name: 'Jumbo Rp 10.000', exact: true }).click();
				await page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();
				await page.getByRole('button', { name: /^Bayar Rp/ }).click();
				await page.getByLabel('Nama Pelanggan').fill(`UAT shift quota ${method}`);
				await page.getByRole('button', { name: method, exact: true }).click();
				await page.getByRole('button', { name: 'Konfirmasi & Proses Transaksi' }).click();
				if (method === 'Tunai') {
					await page.getByPlaceholder('0', { exact: true }).fill('12000');
					await page.getByRole('button', { name: 'Selesai', exact: true }).click();
				} else await page.getByRole('button', { name: 'Sudah Diperiksa' }).click();
				await expect(
					page.getByText('Tersimpan di perangkat dan menunggu sinkronisasi.')
				).toBeVisible();
			}
			// A retry caught mid-flight by the close escapes the route mock and reaches the server.
			// Going offline stops new retries; wait for the current one to settle before closing.
			const queueStatuses = () =>
				page.evaluate(async () => {
					const path = '/src/lib/utils/offline.ts';
					return (await (await import(/* @vite-ignore */ path)).getPendingTransactions()).map(
						(row: { status: string }) => row.status
					);
				});
			await queueStatuses();
			await context.setOffline(true);
			await expect.poll(queueStatuses).not.toContain('syncing');
			await page.close();
			await context.setOffline(false);
			const reopened = await context.newPage();
			await reopened.goto('/pos');
			await expect(
				reopened.getByRole('button', { name: /(?:Pilih|Tambah) Es Teh UAT/ })
			).toBeVisible({ timeout: 60_000 });
			const pending = () =>
				reopened.evaluate(async () => {
					const path = '/src/lib/utils/offline.ts';
					return (await (await import(/* @vite-ignore */ path)).getPendingTransactions()).map(
						(row: { request: { idempotency_key: string } }) => row.request
					);
				});
			const requests = await pending();
			expect(requests).toHaveLength(2);
			expect(await summary()).toEqual(before);
			await context.unroute('**/api/pos/transaction');
			// Restore service without toggling connectivity or manually draining the queue.
			await expect.poll(async () => (await pending()).length, { timeout: 60000 }).toBe(0);
			for (const request of requests) {
				const result = await reopened.evaluate(async (body) => {
					const { token } = await (await fetch('/api/csrf')).json();
					return (
						await fetch('/api/pos/transaction', {
							method: 'POST',
							headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
							body: JSON.stringify(body)
						})
					).json();
				}, request);
				expect(result.idempotent).toBe(true);
				ids.add(result.data.transaction_id);
			}
			expect(ids.size).toBe(2);
			expect(await summary()).toMatchObject({
				uangKasir: before.uangKasir + 10000,
				pemasukanTunai: before.pemasukanTunai + 10000,
				pemasukanNonTunai: before.pemasukanNonTunai + 10000,
				baris: before.baris + 2
			});
		} finally {
			for (const id of ids) await cleanupTransaction(observer, id);
			await observer.close();
		}
	});

	test('scoped cashier POS retries the exact payment after reloading', async ({ page }) => {
		let firstBody = '';
		let attempts = 0;
		await page.setViewportSize({ width: 420, height: 800 });
		await selectMockKioskBranch(page.context(), 'samarinda');
		await page.context().route('**/api/pos/kiosk', async (route) => {
			const request = route.request();
			if (request.method() === 'GET')
				return route.fulfill({
					json: {
						scope: 'operasional',
						branch: 'samarinda',
						userId: 'scoped-fixture',
						username: 'Uji',
						expiresAt: Date.now() + 60000,
						pinRequired: false,
						shiftStatus: { state: 'open', id: 'shift-fixture', openingCash: 10000 },
						products: [
							{
								id: 'juice',
								nama: 'Jus Uji',
								harga: 10000,
								hargaJumbo: 15000,
								tipe: 'minuman',
								addOns: []
							}
						]
					}
				});
			attempts++;
			const body = request.postData() || '';
			if (attempts === 1) {
				firstBody = body;
				return route.abort('failed');
			}
			expect(body).toEqual(firstBody);
			const { sale } = request.postDataJSON();
			return route.fulfill({
				json: {
					receiptId: sale.id,
					orderNumber: 7,
					receipt: {
						items: [
							{
								product_id: 'juice',
								nama: 'Jus Uji',
								jumlah: 1,
								harga: 10000,
								nominal: 10000,
								harga_dasar: 10000,
								total_tambahan: 0,
								tambahan: []
							}
						],
						total_amount: 10000,
						total_qty: 1,
						customer_name: 'Pelanggan Uji',
						cash_received: 12000,
						change: 2000,
						metode_bayar: 'tunai',
						committed_at: '2026-12-01T01:00:00.000Z'
					}
				}
			});
		});
		await page.goto('/pos');
		await expect(page.getByRole('main', { name: 'Kasir POS' })).toBeVisible({ timeout: 30000 });
		await expect(page.getByRole('link', { name: 'Periksa pembayaran' })).toHaveCount(0);
		await page.getByRole('button', { name: /(?:Pilih|Tambah) Jus Uji/ }).click();
		await page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();
		await page.getByRole('button', { name: /^Buka keranjang pesanan/ }).click();
		await page.getByRole('button', { name: /^Lanjut ke Pembayaran/ }).click();
		const otherTab = await page.context().newPage();
		await otherTab.goto('/pos/bayar');
		await otherTab.getByLabel('Nama Pelanggan').fill('Pelanggan Uji');
		await otherTab.getByRole('button', { name: 'Tunai', exact: true }).click();
		await otherTab.getByRole('button', { name: 'Konfirmasi & Proses Transaksi' }).click();
		await otherTab.getByPlaceholder('0', { exact: true }).fill('12000');
		await page.getByLabel('Nama Pelanggan').fill('Pelanggan Uji');
		await page.getByRole('button', { name: 'Tunai', exact: true }).click();
		await page.getByRole('button', { name: 'Konfirmasi & Proses Transaksi' }).click();
		await page.getByPlaceholder('0', { exact: true }).fill('12000');
		await page.getByRole('button', { name: 'Selesai', exact: true }).click();
		await expect.poll(() => attempts).toBe(1);
		const paymentStatus = page
			.getByRole('status')
			.filter({ hasText: 'Pembayaran belum terkonfirmasi' });
		await expect(
			paymentStatus.getByText('Pembayaran belum terkonfirmasi', { exact: true })
		).toBeVisible();
		await expect(
			paymentStatus.getByText('Jangan buat transaksi baru untuk pembayaran ini.')
		).toBeVisible();
		await page.reload();
		await expect(page.getByRole('button', { name: 'Ulangi pembayaran yang sama' })).toBeVisible();
		await page.goto('/pos');
		await page.getByRole('link', { name: 'Periksa pembayaran' }).click();
		await page.getByRole('button', { name: 'Ulangi pembayaran yang sama' }).click();
		await expect(page.getByText('Transaksi Berhasil!', { exact: true })).toBeVisible();
		await otherTab.getByRole('button', { name: 'Selesai', exact: true }).click();
		await expect(otherTab.getByText(/Keranjang berubah di tab lain/)).toBeVisible();
		await otherTab.close();
		expect(attempts).toBe(2);
		expect(JSON.parse(firstBody)).toMatchObject({
			expectedBranch: 'samarinda',
			expectedUserId: 'scoped-fixture',
			sale: { shiftId: 'shift-fixture', cash: 12000 }
		});
	});

	test('returning from an empty payment tab preserves another tab’s new draft', async ({
		page,
		context
	}) => {
		await selectMockKioskBranch(context, auditScope.branch);
		await context.route('**/api/pos/kiosk', (r) =>
			r.fulfill({
				json: {
					...auditScope,
					scope: 'operasional',
					username: 'Uji',
					expiresAt: Date.now() + 600000,
					pinRequired: false,
					products: [
						{
							id: 'juice',
							nama: 'Jus Uji',
							harga: 10000,
							hargaJumbo: 15000,
							tipe: 'minuman',
							addOns: []
						}
					]
				}
			})
		);
		await page.goto('/pos/bayar');
		await expect(page.getByText('Keranjang Masih Kosong', { exact: true })).toBeVisible();
		const edit = await context.newPage();
		await edit.goto('/pos');
		await edit.getByRole('button', { name: /^(?:Pilih|Tambah) Jus Uji/ }).click();
		await edit.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();
		const read = () =>
			edit.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? 'null')?.items.length, key);
		expect(await read()).toBe(1);
		await page.getByRole('link', { name: 'Kembali ke Kasir', exact: true }).click();
		await expect(page).toHaveURL(/\/pos$/);
		expect(await read(), 'new cart must survive navigation from an empty tab').toBe(1);
		await page.goto('/pos/bayar');
		await page.getByRole('button', { name: 'Batalkan Transaksi' }).click();
		await edit.getByRole('button', { name: /^(?:Pilih|Tambah) Jus Uji/ }).click();
		await edit.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();
		const draft = await edit.evaluate((k) => localStorage.getItem(k), key);
		expect(JSON.parse(draft!).items[0].jumlah).toBe(2);
		await page.getByRole('button', { name: 'Ya, Batalkan' }).click();
		await expect(page).toHaveURL(/\/pos$/);
		expect(await edit.evaluate((k) => localStorage.getItem(k), key)).toBe(draft);
	});
}
