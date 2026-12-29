import { expect, test } from '@playwright/test';
import { loginAsOwner } from '../helpers';
import { selectMockKioskBranch, cleanupTransaction, auditScope, key } from './support';

export function registerCheckoutRecovery() {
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
					lines: [
						{ productId: 'juice', qty: 1, unitPrice: 10000, portion: 'reguler', addOnIds: [] }
					],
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
		await page.evaluate(
			({ pending, sale }) => localStorage.setItem(pending, JSON.stringify(sale)),
			{
				pending,
				sale
			}
		);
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
	for (const scenario of [
		'replaced-cart',
		'oversized-offline',
		'valid-offline',
		'qris-rejected'
	] as const) {
		test(`managed payment protects ${scenario}`, async ({ page }) => {
			await page.goto('/login');
			await expect(page.locator('form[data-hydrated="true"]')).toBeVisible({ timeout: 60000 });
			let submitted = 0;
			let rejectedId = '';
			await page.route('**/api/pos/kiosk', (route) => {
				submitted++;
				if (scenario === 'qris-rejected') {
					const { sale } = route.request().postDataJSON();
					expect(sale.qrisConfirmed).toBe(true);
					rejectedId = sale.id;
					return route.fulfill({
						status: 409,
						json: { message: 'Stok sudah dialokasikan.' },
						headers: { 'X-Zpos-Rejected-Sale': sale.id }
					});
				}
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
				const size = scenario === 'oversized-offline' ? 21 : scenario === 'valid-offline' ? 20 : 1;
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
								payment: scenario === 'qris-rejected' ? 'qris' : 'tunai',
								cash: 25000,
								customerName: 'Uji',
								offline: scenario === 'valid-offline' || scenario === 'oversized-offline',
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
					review: (await readKioskSales(scope)).find(
						(row: { review: string | null }) => row.review
					),
					pending: localStorage.getItem('pos_kiosk_pending:' + JSON.stringify(['berau', 'fixture']))
				};
			}, scenario);
			if (scenario === 'qris-rejected') {
				expect(result.message).toBe('');
				expect(result.queued).toBe(1);
				expect(result.review.sale.id).toBe(rejectedId);
				expect(result.review.review).toContain('Jangan tagih ulang');
				expect(result.lines).toBe(0);
			} else if (scenario === 'valid-offline') {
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
			expect(submitted).toBe(scenario === 'qris-rejected' ? 1 : 0);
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
			await expect(
				page.getByText('Tersimpan di perangkat dan menunggu sinkronisasi.')
			).toBeVisible();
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
}
