import { expect, test } from '@playwright/test';
import { csrfPost, loginAsOwner } from '../helpers';
import { checkoutUatOrder, cleanupTransaction } from '../antreanHelpers';

export function registerCallerAndReceipts() {
	test('compiled caller updates the Antrean badge over WebSocket after checkout on another device', async ({
		page,
		browser
	}) => {
		const cashier = await browser.newPage();
		try {
			await loginAsOwner(cashier, test.info().title + 'A');
			let receivedSale = false;
			page.on('websocket', (socket) => {
				if (new URL(socket.url()).pathname !== '/api/realtime') return;
				socket.on('framereceived', ({ payload }) => {
					if (typeof payload !== 'string' || !payload.startsWith('{')) return;
					if (['buku_kas', 'transaksi_kasir'].includes(JSON.parse(payload).table))
						receivedSale = true;
				});
			});
			const initial = page.waitForResponse((response) => {
				const url = new URL(response.url());
				return url.pathname === '/api/antrean' && url.searchParams.get('count_only') === '1';
			});
			await loginAsOwner(page);
			const before = (await (await initial).json()).data.pending_count;
			expect(Number.isSafeInteger(before)).toBe(true);
			const badge = page.getByRole('navigation', { name: 'Navigasi utama' }).getByRole('status', {
				name: /pesanan belum selesai/
			});
			if (before > 0) await expect(badge).toHaveText(String(before));
			let navigated = false;
			page.on('framenavigated', (frame) => {
				if (frame === page.mainFrame()) navigated = true;
			});
			const order = await checkoutUatOrder(cashier, 'UAT realtime Antrean');
			try {
				await expect.poll(() => receivedSale).toBe(true);
				await expect(badge).toHaveAccessibleName(`${before + 1} pesanan belum selesai`);
				expect(navigated).toBe(false);
			} finally {
				await cleanupTransaction(cashier, order.transactionId);
			}
		} finally {
			await cashier.close();
		}
	});

	test('compiled offline launch keeps Catat and committed receipts without crossing accounts', async ({
		page,
		context
	}) => {
		await loginAsOwner(page);
		const order = await checkoutUatOrder(page, 'Struk offline uji');
		const receiptCard = page.getByRole('button', {
			name: new RegExp(`^Nomor pesanan ${order.orderLabel}(?: |$)`)
		});
		await page.goto('/pengaturan/riwayat');
		await expect(receiptCard).toBeVisible();
		await expect
			.poll(() =>
				page.evaluate(() => Boolean(localStorage.getItem('zatiaras_offline_records_v1:struk')))
			)
			.toBe(true);
		const historyRoute = '**/api/pos/history?*';
		for (const status of [429, 503]) {
			await context.route(historyRoute, (route) =>
				route.fulfill({ status, json: { message: 'Uji gangguan' } })
			);
			await page.goto('/pengaturan/riwayat');
			expect(await page.evaluate(() => navigator.onLine)).toBe(true);
			await expect(page.getByText('Struk tersimpan di HP ini.', { exact: false })).toBeVisible();
			await expect(receiptCard).toBeVisible();
			await context.unroute(historyRoute);
		}
		await context.route(historyRoute, (route) =>
			route.fulfill({ status: 403, json: { message: 'Uji akses ditolak' } })
		);
		await page.goto('/pengaturan/riwayat');
		await expect(page.getByText('Gagal memuat data transaksi')).toBeVisible();
		await expect(receiptCard).toHaveCount(0);
		await expect
			.poll(() => page.evaluate(() => localStorage.getItem('zatiaras_offline_records_v1:struk')))
			.toBeNull();
		await context.unroute(historyRoute);
		await page.goto('/pengaturan/riwayat');
		await expect(receiptCard).toBeVisible();
		await page.goto('/catat');
		await expect(page.locator('#catat-form')).toBeVisible();
		await expect
			.poll(() =>
				page.evaluate(() => Boolean(localStorage.getItem('zatiaras_offline_records_v1:catat')))
			)
			.toBe(true);
		await expect
			.poll(() =>
				page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.active?.state)
			)
			.toBe('activated');
		await expect
			.poll(() =>
				page.evaluate(() => {
					const records = JSON.parse(
						localStorage.getItem('zatiaras_offline_records_v1:catat') ?? 'null'
					);
					const shift = JSON.parse(localStorage.getItem('zatiaras_catat_shift_v1') ?? 'null');
					return Boolean(
						shift?.id &&
						shift.scope?.branch === 'samarinda' &&
						shift.scope.userId === records?.scope?.userId &&
						shift.scope.revision === records?.scope?.revision &&
						shift.scope.role === records?.scope?.role
					);
				})
			)
			.toBe(true);
		const name = 'Pengeluaran offline uji';
		await context.setOffline(true);
		await page.reload();
		await expect(
			page.getByText('Mode lokal. Catatan menunggu sinkronisasi dan belum masuk laporan.')
		).toBeVisible();
		await page.getByRole('button', { name: '- Pengeluaran' }).click();
		await page.locator('#nominal-input').fill('7500');
		await page.locator('#nama-input').fill(name);
		await page
			.getByRole('button', { name: /Simpan Transaksi/ })
			.filter({ visible: true })
			.click();
		await expect(page.getByText('Tersimpan di HP. Belum masuk laporan.')).toBeVisible();
		await page.reload();
		await expect(page.getByText(name, { exact: true })).toBeVisible();
		await expect(page.getByText('Belum tersinkron', { exact: true })).toBeVisible();
		await page.goto('/pengaturan/riwayat');
		await expect(page).toHaveURL(/\/offline\/struk$/);
		await expect(page.getByText('Struk tersimpan di HP ini.', { exact: false })).toBeVisible();
		await expect(receiptCard).toBeVisible();
		await receiptCard.click();
		await expect(page.getByRole('dialog', { name: 'Detail Transaksi' })).toBeVisible();
		await expect(page.getByRole('dialog', { name: 'Detail Transaksi' })).toContainText(
			order.customer
		);
		await page.reload();
		await expect(page).toHaveURL(/\/offline\/struk$/);
		await expect(receiptCard).toBeVisible();
		await page.evaluate(() => localStorage.setItem('selectedBranch', 'berau'));
		await page.reload();
		await expect(page).toHaveURL(/\/offline\/struk$/);
		await expect(
			page.getByText('Belum ada salinan struk untuk sesi ini.', { exact: false })
		).toBeVisible();
		await expect(receiptCard).toHaveCount(0);
		await page.goto('/catat');
		await expect(page.locator('#catat-form')).not.toBeVisible();

		await page.evaluate(() => localStorage.setItem('selectedBranch', 'samarinda'));
		const synced = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === '/api/buku-kas' &&
				response.request().method() === 'POST' &&
				response.ok()
		);
		await context.setOffline(false);
		const response = await synced;
		const { payload } = response.request().postDataJSON();
		expect(payload).toMatchObject({ nominal: 7500, deskripsi: name, tipe: 'out' });
		expect(typeof payload.queued_catat_user_id).toBe('string');
		const replay = await csrfPost(page, '/api/buku-kas', { branch: 'samarinda', payload });
		expect(replay.ok()).toBe(true);
		expect((await replay.json()).duplicate).toBe(true);
		await expect
			.poll(async () => {
				const result = await page.request.get(
					`/api/buku-kas?sumber=catat&id=${encodeURIComponent(payload.id)}`
				);
				return result.ok() ? (await result.json()).length : -1;
			})
			.toBe(1);
		const { token } = await (await page.request.get('/api/csrf')).json();
		const wrongUser = await page.request.post('/api/buku-kas', {
			headers: { 'X-CSRF-Token': token },
			data: { branch: 'samarinda', payload: { ...payload, queued_catat_user_id: 'different-user' } }
		});
		expect(wrongUser.status()).toBe(403);
		await expect((await wrongUser.json()).message).toContain(
			'akun, cabang dan izin Catat yang sama'
		);
		const wrongShift = await csrfPost(page, '/api/buku-kas', {
			branch: 'samarinda',
			payload: { ...payload, id: 'owned-wrong-catat-shift', id_sesi_toko: 'closed-absent' }
		});
		expect(wrongShift.status()).toBe(409);
		await cleanupTransaction(page, order.transactionId);
	});

	test('compiled offline launch offers a native receipt retry when entry modules abort', async ({
		page
	}) => {
		const entry = '**/_app/immutable/entry/*.js';
		const blocked = page.waitForEvent('requestfailed', (request) =>
			new URL(request.url()).pathname.startsWith('/_app/immutable/entry/')
		);
		await page.route(entry, (route) => route.abort('aborted'));
		await page.goto('/offline/struk');
		await blocked;
		const retry = page.getByRole('link', { name: 'Muat ulang riwayat struk' });
		await expect(retry).toBeVisible();
		await expect(retry).toHaveAttribute('href', '/offline/struk');
		await page.unroute(entry);
		await retry.click();
		await expect(
			page.getByText('Belum ada salinan struk untuk sesi ini.', { exact: false })
		).toBeVisible();
		await expect(retry).toHaveCount(0);
	});

	test('compiled offline launch reopens saved receipts without a manual retry', async ({
		page,
		context
	}) => {
		await loginAsOwner(page);
		const order = await checkoutUatOrder(page, 'Struk buka ulang');
		const cardName = new RegExp(`^Nomor pesanan ${order.orderLabel}(?: |$)`);
		await page.goto('/pengaturan/riwayat');
		await expect(page.getByRole('button', { name: cardName })).toBeVisible();
		await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
		await context.setOffline(true);
		const viewer = await context.newPage();
		try {
			const card = viewer.getByRole('button', { name: cardName });
			// Every navigation must hydrate unaided, including a cold tab and repeated reloads.
			for (let pass = 0; pass < 4; pass++) {
				const response =
					pass === 0 ? await viewer.goto('/pengaturan/riwayat') : await viewer.reload();
				expect(response?.fromServiceWorker()).toBe(true);
				await expect(viewer).toHaveURL(/\/offline\/struk$/);
				await expect(card).toBeVisible();
				await expect(viewer.getByRole('link', { name: 'Muat ulang riwayat struk' })).toHaveCount(0);
			}
			await card.click();
			const details = viewer.getByRole('dialog', { name: 'Detail Transaksi' });
			await expect(details).toContainText(order.customer);
			await page.evaluate(() => localStorage.setItem('selectedBranch', 'berau'));
			await expect(details).toHaveCount(0);
			await expect(card).toHaveCount(0);
			await expect(
				viewer.getByText('Belum ada salinan struk untuk sesi ini.', { exact: false })
			).toBeVisible();
		} finally {
			await viewer.close();
			await page.evaluate(() => localStorage.setItem('selectedBranch', 'samarinda'));
			await context.setOffline(false);
			await cleanupTransaction(page, order.transactionId);
		}
	});
}
