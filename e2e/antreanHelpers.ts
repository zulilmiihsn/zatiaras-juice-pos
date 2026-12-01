import { expect, type Page } from '@playwright/test';
import { csrfMutate } from './helpers';

export interface UatOrder {
	transactionId: string;
	orderLabel: string;
	customer: string;
}

export async function cleanupTransaction(page: Page, transactionId: string): Promise<void> {
	const response = await csrfMutate(
		page,
		'DELETE',
		`/api/transaksi-kasir?transaction_id=${encodeURIComponent(transactionId)}`,
		undefined
	);
	expect(response.ok(), `Cleanup transaksi gagal: ${response.status()}`).toBe(true);
}

/** Checkout tunai 1 Es Teh UAT jumbo + gula/es non-normal; kembalikan identitasnya. */
export async function checkoutUatOrder(page: Page, customer: string): Promise<UatOrder> {
	await page.goto('/pos');
	const product = page.getByRole('button', {
		name: /(?:Pilih|Tambah) Es Teh UAT/
	});
	await expect(product).toBeVisible({ timeout: 60_000 });
	await product.click();
	await page.getByRole('button', { name: 'Jumbo Rp 10.000', exact: true }).click();
	await page.getByRole('button', { name: 'Sedikit Gula', exact: true }).click();
	await page.getByRole('button', { name: 'Tanpa Es', exact: true }).click();
	await page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }).click();

	const openCart = page.getByRole('button', { name: /^Buka keranjang/ });
	if (await openCart.isVisible({ timeout: 2000 }).catch(() => false)) {
		await openCart.click();
		await page.getByRole('button', { name: /^Lanjut ke Pembayaran/ }).click();
	} else {
		await page.getByRole('button', { name: /^Bayar Rp/ }).click();
	}

	await expect(page).toHaveURL(/\/pos\/bayar$/);
	await page.getByLabel('Nama Pelanggan').fill(customer);
	await page.getByRole('button', { name: 'Tunai', exact: true }).click();
	await page.getByRole('button', { name: 'Konfirmasi & Proses Transaksi', exact: true }).click();
	await expect(page.getByText('Pembayaran Tunai', { exact: true })).toBeVisible();
	await page.getByPlaceholder('0', { exact: true }).fill('12000');
	const checkoutResponse = page.waitForResponse(
		(response) =>
			response.url().endsWith('/api/pos/transaction') && response.request().method() === 'POST'
	);
	await page.getByRole('button', { name: 'Selesai', exact: true }).click();
	const response = await checkoutResponse;
	expect(response.ok()).toBe(true);
	const payload = (await response.json()) as {
		data?: { transaction_id?: string };
	};
	const transactionId = payload.data?.transaction_id || '';
	expect(transactionId).not.toBe('');
	await expect(page.getByText('Transaksi Berhasil!', { exact: true })).toBeVisible();
	const orderChip = page.getByLabel(/^Nomor pesanan \d+$/);
	await expect(orderChip).toBeVisible();
	const orderLabel = (await orderChip.textContent())?.trim() ?? '';
	expect(orderLabel).toMatch(/^\d{3,}$/);
	return { transactionId, orderLabel, customer };
}

export async function selectTab(page: Page, name: string): Promise<void> {
	const tab = page.getByRole('tab', { name, exact: true });
	await expect(async () => {
		await tab.click();
		await expect(tab).toHaveAttribute('aria-selected', 'true');
	}).toPass({ timeout: 30_000 });
}

export function queueFixtures(count = 51) {
	return Array.from({ length: count }, (_, index) => {
		const n = index + 1;
		const suffix = String(n).padStart(4, '0');
		return {
			buku_kas_id: `bk-fixture-${suffix}`,
			transaction_id: `transaction-fixture-${suffix}`,
			idempotency_key: `antrean-fixture-${suffix}`,
			nomor_harian: n,
			tanggal_nomor: '2026-10-02',
			nama_pelanggan: `Pelanggan fixture ${n}`,
			waktu: new Date(Date.UTC(2026, 9, 2, 1, index)).toISOString(),
			metode_bayar: 'tunai',
			nominal: 10000,
			jumlah: 1,
			preparation_state: 'pending' as const,
			preparation_revision: 0,
			preparation_completed_at: null,
			preparation_completed_by: null,
			items: [
				{
					id: `item-${suffix}`,
					produk_id: null,
					nama: 'Jus fixture',
					jumlah: 1,
					harga: 10000,
					nominal: 10000,
					gula: null,
					es: null,
					catatan: null,
					tambahan: []
				}
			]
		};
	});
}

export async function routeQueueFixtures(page: Page, count = 51): Promise<void> {
	const rows = queueFixtures(count);
	await page.route('**/api/antrean?*', async (route) => {
		const url = new URL(route.request().url());
		const offset = Number(url.searchParams.get('cursor') || 0);
		const limit = Number(url.searchParams.get('limit') || 50);
		const source = url.searchParams.get('state') === 'done' ? [] : rows;
		const items = source.slice(offset, offset + limit);
		const hasMore = offset + limit < source.length;
		await route.fulfill({
			json: {
				ok: true,
				data: {
					items,
					pending_count: rows.length,
					hasMore,
					nextCursor: hasMore ? String(offset + limit) : null
				}
			}
		});
	});
}
