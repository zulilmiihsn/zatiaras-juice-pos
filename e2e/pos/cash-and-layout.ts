import { expect, test } from '@playwright/test';
import { loginAsOwner } from '../helpers';
import { cleanupTransaction } from './support';

export function registerCashAndLayout() {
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
						response.url().endsWith('/api/pos/transaction') &&
						response.request().method() === 'POST'
				);
				await page.getByRole('button', { name: 'Selesai', exact: true }).click();
				try {
					const processing = page.getByRole('button', { name: 'Memproses…', exact: true });
					await expect(processing).toBeDisabled();
					await processing.evaluate((button: HTMLButtonElement) => button.click());
					await expect.poll(() => checkoutRequests).toBe(1);
					await expect(
						page.getByText(
							'Transaksi masih diproses. Jangan tutup halaman atau buat transaksi baru.'
						)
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
}
