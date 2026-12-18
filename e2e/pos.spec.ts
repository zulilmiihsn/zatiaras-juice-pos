import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { loginAsOwner, readUatPassword } from './helpers';

async function selectMockKioskBranch(context: BrowserContext, branch: string) {
	await context.addInitScript((selectedBranch) => {
		if (!localStorage.getItem('selectedBranch'))
			localStorage.setItem('selectedBranch', selectedBranch);
	}, branch);
}

async function loginAs(page: Page, username: string) {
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

async function cleanupTransaction(page: Page, transactionId: string) {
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
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
		true
	);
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
			salesSummary: { cashSales: 0, nonCashSales: 0, expectedCash: input.openingCash, saleCount: 0 }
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
					response.url().endsWith('/api/pos/transaction') && response.request().method() === 'POST',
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
		await page.close();
		const reopened = await context.newPage();
		await reopened.goto('/pos');
		await expect(reopened.getByRole('button', { name: /(?:Pilih|Tambah) Es Teh UAT/ })).toBeVisible(
			{ timeout: 60_000 }
		);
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

const auditScope = {
	branch: 'samarinda',
	userId: 'scoped-fixture',
	shiftStatus: { state: 'open', id: 'shift-fixture', openingCash: 0 }
};
const key =
	'pos_kiosk_cart:' +
	JSON.stringify([auditScope.branch, auditScope.userId, auditScope.shiftStatus.id]);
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
test('legacy offline retry keeps an identical replacement draft', async ({ page }) => {
	await page.goto('/login');
	await expect(page.locator('form[data-hydrated="true"]')).toBeVisible();
	const r = await page.evaluate(
		async ({ scope, key }) => {
			const mods = [
				'/src/lib/stores/posCart.svelte.ts',
				'/src/lib/services/kioskPosPayment.ts',
				'/src/lib/services/kioskSaleOutbox.ts'
			];
			const [{ createPosCart }, { payKiosk }, { readKioskSales }] = await Promise.all(
				mods.map((url) => import(/* @vite-ignore */ url))
			);
			const store = createPosCart(key),
				pending = 'pos_kiosk_pending:' + JSON.stringify([scope.branch, scope.userId]);
			const line = { product: { id: 'juice', harga: 10000 }, jumlah: 1, addOns: [] };
			const oldSale = {
				id: crypto.randomUUID(),
				shiftId: scope.shiftStatus.id,
				payment: 'tunai',
				cash: 12000,
				customerName: 'Uji',
				qrisConfirmed: false,
				lines: [{ productId: 'juice', qty: 1, unitPrice: 10000, portion: 'reguler', addOnIds: [] }],
				queuedAt: Date.now()
			};
			store.items = [line];
			localStorage.setItem(pending, JSON.stringify(oldSale));
			store.clearCart();
			store.items = [line];
			const replacement = store.revision;
			const retryView = createPosCart(key);
			await payKiosk(scope, { action: 'retry' }, () => retryView.clearCart());
			return {
				sameQueued: (await readKioskSales(scope)).filter(
					(row: { sale: { id: string } }) => row.sale.id === oldSale.id
				).length,
				items: createPosCart(key).items.length,
				keptRevision: createPosCart(key).revision === replacement
			};
		},
		{ scope: auditScope, key }
	);
	expect(r).toEqual({ sameQueued: 1, items: 1, keptRevision: true });
});
test('a scoped rejection on uncertain retry goes to durable review, never a second sale', async ({
	page
}) => {
	const sale = {
		id: 'retry-audit-test',
		shiftId: auditScope.shiftStatus.id,
		payment: 'qris',
		cash: 10000,
		customerName: 'Uji',
		qrisConfirmed: true,
		lines: [{ productId: 'juice', qty: 1, unitPrice: 10000, portion: 'reguler', addOnIds: [] }]
	};
	let calls = 0;
	await selectMockKioskBranch(page.context(), auditScope.branch);
	await page.route('**/api/pos/kiosk', (r) => {
		if (r.request().method() === 'GET')
			return r.fulfill({
				json: {
					...auditScope,
					scope: 'operasional',
					username: 'Uji',
					expiresAt: Date.now() + 600000,
					pinRequired: false,
					products: []
				}
			});
		expect(r.request().postDataJSON().sale).toEqual(sale);
		calls++;
		return r.fulfill({
			status: 409,
			json: { message: 'Shift aktif sudah berubah.' },
			headers: calls === 2 ? { 'X-Zpos-Rejected-Sale': sale.id } : {}
		});
	});
	await page.goto('/login');
	await expect(page.locator('form[data-hydrated="true"]')).toBeVisible();
	const pending = 'pos_kiosk_pending:' + JSON.stringify([auditScope.branch, auditScope.userId]);
	await page.evaluate(({ pending, sale }) => localStorage.setItem(pending, JSON.stringify(sale)), {
		pending,
		sale
	});
	await page.goto('/pos/bayar');
	const retry = page.getByRole('button', { name: 'Ulangi pembayaran yang sama' });
	await retry.click();
	await expect(page.getByText('Shift aktif sudah berubah.', { exact: true })).toBeVisible();
	expect(await page.evaluate((k) => localStorage.getItem(k), pending)).toBeTruthy();
	await page.getByRole('button', { name: 'Mengerti' }).click();
	await page.evaluate(() => {
		const put = IDBObjectStore.prototype.put;
		IDBObjectStore.prototype.put = function (v, k) {
			if (typeof k === 'string' && k.startsWith('kiosk-sales-v1:')) {
				IDBObjectStore.prototype.put = put;
				throw new DOMException('Fixture', 'QuotaExceededError');
			}
			return put.call(this, v, k);
		};
	});
	await retry.click();
	await expect(page.getByText(/Catatan pemeriksaan belum tersimpan/)).toBeVisible();
	await page.reload();
	await page.getByRole('button', { name: 'Simpan untuk diperiksa' }).click();
	await expect(page).toHaveURL(/\/pos$/);
	await expect(page.getByText('1 transaksi perlu diperiksa')).toBeVisible();
	await page.getByText('Lihat alasan', { exact: true }).click();
	await expect(page.getByText(/Shift aktif sudah berubah/)).toBeVisible();
	expect(await page.evaluate((k) => localStorage.getItem(k), pending)).toBeNull();
	await page.reload();
	await expect(page.getByText('1 transaksi perlu diperiksa')).toBeVisible();
	expect(calls).toBe(2);
});

// Exercise the payment service with real browser storage and Web Locks, without an actual charge.
for (const scenario of ['replaced-cart', 'oversized-offline', 'valid-offline'] as const) {
	test(`managed payment protects ${scenario}`, async ({ page }) => {
		await page.goto('/login');
		await expect(page.locator('form[data-hydrated="true"]')).toBeVisible({ timeout: 60000 });
		let submitted = 0;
		await page.route('**/api/pos/kiosk', (route) => {
			submitted++;
			return route.fulfill({ status: 409, json: { message: 'Unexpected checkout request' } });
		});
		const result = await page.evaluate(async (scenario) => {
			const modules = [
				'/src/lib/stores/posCart.svelte.ts',
				'/src/lib/services/kioskPosPayment.ts',
				'/src/lib/services/kioskSaleOutbox.ts'
			];
			const [{ createPosCart }, { payKiosk }, { readKioskSales }] = await Promise.all(
				modules.map((url) => import(/* @vite-ignore */ url))
			);
			const scope = {
				userId: 'fixture',
				branch: 'berau',
				shiftStatus: { state: 'open', id: 'shift' },
				products: [{ id: 'juice', nama: 'Jus Uji', harga: 1000, addOns: [] }]
			};
			const key = 'pos_kiosk_cart:' + JSON.stringify(['berau', 'fixture', 'shift']);
			const editor = createPosCart(key);
			const line = { product: { id: 'juice', harga: 1000 }, jumlah: 1, addOns: [] };
			const size = scenario === 'replaced-cart' ? 1 : scenario === 'valid-offline' ? 20 : 21;
			editor.items = Array.from({ length: size }, (_, i) => ({
				...line,
				catatan: String(i)
			}));
			const checkout = createPosCart(key);
			const viewed = [...checkout.items];
			if (scenario === 'replaced-cart') {
				editor.clearCart();
				editor.items = viewed;
			}
			let message = '';
			try {
				const submit = () =>
					payKiosk(
						scope,
						{
							action: 'new',
							cart: viewed,
							payment: 'tunai',
							cash: 25000,
							customerName: 'Uji',
							offline: scenario !== 'replaced-cart',
							canQueue: () => true,
							cartRevision: checkout.revision
						},
						() => checkout.clearCart()
					);
				await submit();
				if (scenario === 'valid-offline') {
					checkout.items = viewed;
					await submit();
				}
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
			}
			return {
				message,
				lines: createPosCart(key).items.length,
				queued: (await readKioskSales(scope)).length,
				pending: localStorage.getItem('pos_kiosk_pending:' + JSON.stringify(['berau', 'fixture']))
			};
		}, scenario);
		if (scenario === 'valid-offline') {
			expect(result.message).toBe('');
			expect(result.lines).toBe(0);
			expect(result.queued).toBe(2);
		} else {
			expect(result.message).toMatch(
				scenario === 'replaced-cart' ? /Keranjang berubah/ : /20 baris/
			);
			expect(result.lines).toBe(scenario === 'replaced-cart' ? 1 : 21);
			expect(result.queued).toBe(0);
		}
		expect(result.pending).toBeNull();
		expect(submitted).toBe(0);
	});
}

test('lost checkout response preserves the committed sale and replays the same intent once', async ({
	page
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
		await page.getByLabel('Nama Pelanggan').fill('UAT respons terputus');
		await page.getByRole('button', { name: 'Tunai', exact: true }).click();
		await page.getByRole('button', { name: 'Konfirmasi & Proses Transaksi' }).click();
		await page.getByPlaceholder('0', { exact: true }).fill('12000');

		let requestBody = '';
		await page.route('**/api/pos/transaction', async (route) => {
			requestBody = route.request().postData() || '';
			const response = await route.fetch();
			expect(response.ok()).toBe(true);
			const payload = await response.json();
			transactionId = payload.data?.transaction_id || '';
			await route.abort('failed');
		});
		await page.getByRole('button', { name: 'Selesai', exact: true }).click();
		await expect(page.getByText('Tersimpan di perangkat dan menunggu sinkronisasi.')).toBeVisible();
		expect(transactionId).toBeTruthy();
		const queued = await page.evaluate(async () => {
			const path = '/src/lib/utils/offline.ts';
			const offline = await import(/* @vite-ignore */ path);
			return (await offline.getPendingTransactions()).find(
				(entry: { request?: { nama_pelanggan?: string } }) =>
					entry.request?.nama_pelanggan === 'UAT respons terputus'
			);
		});
		expect(queued?.request?.idempotency_key).toBe(JSON.parse(requestBody).idempotency_key);
		await page.unroute('**/api/pos/transaction');
		const replay = await page.evaluate(async (body) => {
			const csrf = await (await fetch('/api/csrf')).json();
			const response = await fetch('/api/pos/transaction', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf.token },
				body
			});
			return { status: response.status, body: await response.json() };
		}, requestBody);
		expect(replay.status).toBe(200);
		expect(replay.body.data?.transaction_id).toBe(transactionId);
		expect(replay.body.idempotent).toBe(true);
	} finally {
		await page.unroute('**/api/pos/transaction');
		if (transactionId) await cleanupTransaction(page, transactionId);
		await page.evaluate(async () => {
			const path = '/src/lib/utils/offline.ts';
			const offline = await import(/* @vite-ignore */ path);
			const pending = await offline.getPendingTransactions();
			for (const entry of pending) {
				if (entry.request?.nama_pelanggan === 'UAT respons terputus') {
					await offline.removePendingTransaction(entry.queue_id);
				}
			}
		});
	}
});

test('POS header fills the catalog column and the cart is a side column flush to the right edge', async ({
	page
}) => {
	await loginAsOwner(page);
	await page.goto('/pos');
	await expect(page.getByRole('button', { name: /(?:Pilih|Tambah) Es Teh UAT/ })).toBeVisible({
		timeout: 60_000
	});
	const header = page.getByRole('main', { name: 'Kasir POS' }).locator('.page-header');
	for (const viewport of [
		// headerX = lebar sidebar, headerWidth = viewport - sidebar - keranjang samping.
		{ name: 'desktop', width: 1920, height: 1080, headerX: 208, headerWidth: 1362 },
		{ name: 'laptop', width: 1280, height: 800, headerX: 208, headerWidth: 722 },
		{ name: 'tablet', width: 820, height: 1180, headerX: 76, headerWidth: 464 },
		{ name: 'mobile', width: 390, height: 844, headerX: 0, headerWidth: 390 }
	]) {
		await page.setViewportSize(viewport);
		await expect.poll(async () => (await header.boundingBox())?.y).toBe(0);
		const headerBounds = await header.boundingBox();
		expect(headerBounds).not.toBeNull();
		expect(headerBounds!.x).toBe(viewport.headerX);
		expect(headerBounds!.width).toBe(viewport.headerWidth);
		await expect(header).toHaveCSS('border-top-left-radius', '0px');
		await expect(header).toHaveCSS('border-top-right-radius', '0px');
		await expect(header).toHaveCSS('border-bottom-left-radius', '40px');
		await expect(header).toHaveCSS('border-bottom-right-radius', '40px');
		await expect(page.getByPlaceholder('Cari menu jus buah, tambahan...')).toBeVisible();
		if (viewport.width >= 768) {
			const searchBounds = await page
				.getByPlaceholder('Cari menu jus buah, tambahan...')
				.boundingBox();
			const cart = page.getByRole('complementary', { name: 'Panel Pesanan Kasir' });
			await expect(cart).toBeVisible();
			const cartBounds = await cart.boundingBox();
			expect(searchBounds).not.toBeNull();
			expect(cartBounds).not.toBeNull();
			expect(searchBounds!.x + searchBounds!.width).toBeLessThanOrEqual(cartBounds!.x);
			// Menempel: header berakhir tepat di tepi keranjang, keranjang menempel ke tepi kanan dan atas layar.
			expect(headerBounds!.x + headerBounds!.width).toBe(cartBounds!.x);
			expect(cartBounds!.x + cartBounds!.width).toBe(viewport.width);
			expect(cartBounds!.y).toBe(0);
			expect(cartBounds!.height).toBe(viewport.height);
		}
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
		).toBe(true);
		await page.screenshot({ path: test.info().outputPath(`pos-header-${viewport.name}.png`) });
	}
});

for (const viewport of [
	{ name: 'desktop', width: 1280, height: 800 },
	{ name: 'mobile', width: 390, height: 844 }
]) {
	test(`owner completes authoritative cash checkout and reports receipt errors through POS UI (${viewport.name})`, async ({
		page
	}) => {
		await page.setViewportSize(viewport);
		await loginAsOwner(page);
		let transactionId = '';
		try {
			await page.goto('/pos');
			const product = page.getByRole('button', {
				name: /(?:Pilih|Tambah) Es Teh UAT/
			});
			// First POS load compiles the catalog route in dev mode; allow the same cold-start budget as login.
			await expect(product).toBeVisible({ timeout: 60_000 });
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
			).toBe(true);
			await page.screenshot({
				path: test.info().outputPath(`pos-${viewport.name}.png`),
				fullPage: true
			});
			await product.click();
			await page.getByRole('button', { name: 'Jumbo Rp 10.000', exact: true }).click();
			await page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();

			const openCart = page.getByRole('button', { name: /^Buka keranjang/ });
			if (await openCart.isVisible({ timeout: 2000 }).catch(() => false)) {
				await openCart.click();
				await page.getByRole('button', { name: /^Lanjut ke Pembayaran/ }).click();
			} else {
				const bayarButton = page.getByRole('button', { name: /^Bayar Rp/ });
				await bayarButton.click();
			}

			await expect(page).toHaveURL(/\/pos\/bayar$/);
			await page.getByLabel('Nama Pelanggan').fill('UAT Browser POS');
			await page.getByRole('button', { name: 'Tunai', exact: true }).click();
			await page
				.getByRole('button', { name: 'Konfirmasi & Proses Transaksi', exact: true })
				.click();

			await expect(page.getByText('Pembayaran Tunai', { exact: true })).toBeVisible();
			const cashInput = page.getByPlaceholder('0', { exact: true });
			await cashInput.fill('12000');
			await expect(cashInput).toHaveValue('12.000');
			await page.getByRole('button', { name: 'C', exact: true }).click();
			await page.getByRole('button', { name: '+ Rp 10.000', exact: true }).click();
			await expect(cashInput).toHaveValue('10.000');
			await cashInput.fill('12000');
			await expect(cashInput).toHaveValue('12.000');
			if (viewport.name === 'desktop') {
				await page.evaluate(async () => {
					const path = '/src/lib/utils/cacheOrchestrator.ts';
					const { cacheOrchestrator } = await import(/* @vite-ignore */ path);
					const original = cacheOrchestrator.invalidateCacheOnChange;
					Object.assign(window, {
						checkoutCacheCalls: 0,
						restoreCheckoutCache: () => (cacheOrchestrator.invalidateCacheOnChange = original)
					});
					cacheOrchestrator.invalidateCacheOnChange = () => {
						(window as unknown as { checkoutCacheCalls: number }).checkoutCacheCalls++;
						return new Promise(() => {});
					};
				});
			}
			let releaseCheckout!: () => void;
			const checkoutGate = new Promise<void>((resolve) => (releaseCheckout = resolve));
			let checkoutRequests = 0;
			await page.route('**/api/pos/transaction', async (route) => {
				if (route.request().method() === 'POST') {
					checkoutRequests++;
					await checkoutGate;
				}
				await route.continue();
			});
			const checkoutResponse = page.waitForResponse(
				(response) =>
					response.url().endsWith('/api/pos/transaction') && response.request().method() === 'POST'
			);
			await page.getByRole('button', { name: 'Selesai', exact: true }).click();
			try {
				const processing = page.getByRole('button', { name: 'Memproses…', exact: true });
				await expect(processing).toBeDisabled();
				await processing.evaluate((button: HTMLButtonElement) => button.click());
				await expect.poll(() => checkoutRequests).toBe(1);
				await expect(
					page.getByText('Transaksi masih diproses. Jangan tutup halaman atau buat transaksi baru.')
				).toBeVisible({ timeout: 12_000 });
			} finally {
				releaseCheckout();
			}
			const response = await checkoutResponse;
			expect(response.ok()).toBe(true);
			const payload = (await response.json()) as {
				data?: {
					transaction_id?: string;
					total_amount?: number;
					receipt?: {
						total_amount?: number;
						cash_received?: number;
						change?: number;
						items?: Array<{ nama?: string }>;
					};
				};
			};
			transactionId = payload.data?.transaction_id || '';
			expect(transactionId).not.toBe('');
			expect(payload.data?.total_amount).toBe(10_000);
			expect(payload.data?.receipt?.total_amount).toBe(10_000);
			expect(payload.data?.receipt?.cash_received).toBe(12_000);
			expect(payload.data?.receipt?.change).toBe(2_000);
			expect(payload.data?.receipt?.items?.[0]?.nama).toBe('Es Teh UAT (Jumbo)');
			await expect(page.getByText('Transaksi Berhasil!', { exact: true })).toBeVisible();
			if (viewport.name === 'desktop') {
				const cacheCalls = await page.evaluate(() => {
					const state = window as unknown as {
						checkoutCacheCalls: number;
						restoreCheckoutCache: () => void;
					};
					state.restoreCheckoutCache();
					return state.checkoutCacheCalls;
				});
				expect(cacheCalls).toBe(4);
			}
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
			).toBe(true);
			await page.screenshot({
				path: test.info().outputPath(`receipt-${viewport.name}.png`),
				fullPage: true
			});
			await expect(page.getByText('Rp 10.000', { exact: true }).first()).toBeVisible();
			const printButton = page.getByRole('button', { name: 'Cetak Struk', exact: true });
			await printButton.click();
			await expect(
				page.getByText('Metode Aplikasi Android membutuhkan perangkat Android', { exact: false })
			).toBeVisible();
			await expect(printButton).toBeEnabled();

			let historyDetailRequests = 0;
			let currentSettingsRequests = 0;
			page.on('request', (request) => {
				if (request.url().includes('/api/transaksi-kasir?')) historyDetailRequests++;
				if (request.url().includes('/api/pengaturan')) currentSettingsRequests++;
			});
			await page.goto('/pengaturan/pemilik/riwayat');
			const historyCard = page.getByRole('button', { name: /Penjualan Es Teh UAT/ });
			await expect(historyCard).toBeVisible({ timeout: 30_000 });
			const settingsRequestsBeforePrint = currentSettingsRequests;
			await historyCard.click();
			const historyDialog = page.getByRole('dialog');
			await expect(historyDialog).toBeVisible();
			const reprintButton = historyDialog.getByRole('button', {
				name: 'Cetak Struk',
				exact: true
			});
			await reprintButton.click({ noWaitAfter: true });
			// This desktop fixture selects the Android printer. The toast marks completion,
			// including any reads that a snapshot reprint must not perform.
			await expect(page.getByText('Gagal mencetak struk', { exact: true })).toBeVisible();
			await expect(reprintButton).toBeEnabled();
			expect(
				historyDetailRequests,
				'snapshot reprint must not query current transaction details'
			).toBe(0);
			expect(
				currentSettingsRequests,
				'history reprint must not fetch additional receipt settings'
			).toBe(settingsRequestsBeforePrint);
		} finally {
			if (transactionId) await cleanupTransaction(page, transactionId);
		}
	});
}

test('pending queue detail stays synchronized and owner can export then remove', async ({
	page,
	context
}) => {
	await loginAsOwner(page);
	await context.setOffline(true);
	await page.evaluate(async () => {
		const now = new Date().toISOString();
		const entry = {
			queue_id: 'e2e-offline-queue',
			type: 'pos_transaction',
			status: 'failed',
			created_at: now,
			updated_at: now,
			attempt_count: 2,
			next_attempt_at: Number.MAX_SAFE_INTEGER,
			last_error: 'Sesi toko transaksi offline tidak valid',
			failure_kind: 'conflict',
			request: {
				idempotency_key: 'e2e-offline-checkout',
				metode_bayar: 'tunai',
				cash_received: 10_000,
				mode: 'offline_replay'
			},
			summary: {
				transaction_code: 'JUS-E2E-OFFLINE',
				total_amount: 10_000,
				jumlah_item: 1,
				created_at: now
			}
		};
		await new Promise<void>((resolve, reject) => {
			const request = indexedDB.open('zatiaras-pending-transactions-v2');
			request.onupgradeneeded = () => {
				if (!request.result.objectStoreNames.contains('pending-transactions')) {
					request.result.createObjectStore('pending-transactions');
				}
			};
			request.onerror = () => reject(request.error);
			request.onsuccess = () => {
				const transaction = request.result.transaction('pending-transactions', 'readwrite');
				transaction.objectStore('pending-transactions').put([entry], 'pending_transactions');
				transaction.oncomplete = () => {
					request.result.close();
					resolve();
				};
				transaction.onerror = () => reject(transaction.error);
			};
		});
		window.dispatchEvent(new CustomEvent('pending-changed'));
	});

	await expect(page.getByTestId('pending-transaction-banner')).toContainText(
		'1 transaksi belum tersinkron'
	);
	await page.getByRole('button', { name: 'Detail', exact: true }).click();
	await expect(page.getByTestId('pending-transaction-sheet')).toContainText('JUS-E2E-OFFLINE');
	await expect(page.getByTestId('pending-transaction-sheet')).toContainText(
		'Sesi toko transaksi offline tidak valid'
	);

	const downloadPromise = page.waitForEvent('download');
	await page
		.getByTestId('pending-transaction-item')
		.getByRole('button', { name: 'Simpan data', exact: true })
		.click();
	const download = await downloadPromise;
	expect(download.suggestedFilename()).toContain('JUS-E2E-OFFLINE');

	await page
		.getByTestId('pending-transaction-item')
		.getByRole('button', { name: 'Hapus dari HP', exact: true })
		.click();
	const confirmation = page.getByTestId('pending-removal-confirmation');
	await expect(confirmation).toBeVisible();
	await confirmation.getByRole('button', { name: 'Hapus dari HP', exact: true }).click();
	await expect(page.getByTestId('pending-transaction-banner')).toBeHidden();
	await context.setOffline(false);
});

test('search and category bar stay pinned while scrolling the catalog', async ({ page }) => {
	await loginAsOwner(page);
	await page.setViewportSize({ width: 1280, height: 500 });
	await page.goto('/pos');
	const search = page.getByPlaceholder('Cari menu jus buah, tambahan...');
	await expect(search).toBeVisible({ timeout: 60_000 });
	const semua = page.getByRole('button', { name: 'Semua', exact: true });
	await expect(semua).toBeVisible();
	await expect(page.getByRole('button', { name: /(?:Pilih|Tambah) Es Teh UAT/ })).toBeVisible({
		timeout: 60_000
	});

	await page.evaluate(() => {
		// Instant: abaikan scroll-behavior smooth agar posisi sinkron terbaca.
		document.documentElement.scrollTo({
			top: document.documentElement.scrollHeight,
			behavior: 'instant' as ScrollBehavior
		});
	});
	await page.waitForFunction(() => document.documentElement.scrollTop > 50, null, {
		timeout: 10_000
	});
	const scrolled = await page.evaluate(() => document.documentElement.scrollTop);
	// Dokumen benar-benar tergulir; bar sticky harus nempel di viewport.
	expect(scrolled).toBeGreaterThan(50);

	await expect(search).toBeVisible({ timeout: 15_000 });
	await expect(semua).toBeVisible({ timeout: 15_000 });
	const searchBox = await search.boundingBox();
	const semuaBox = await semua.boundingBox();
	expect(searchBox).not.toBeNull();
	expect(semuaBox).not.toBeNull();
	expect(searchBox!.y).toBeGreaterThanOrEqual(0);
	expect(searchBox!.y).toBeLessThan(220);
	expect(semuaBox!.y).toBeGreaterThanOrEqual(0);
	expect(semuaBox!.y).toBeLessThan(320);
});
