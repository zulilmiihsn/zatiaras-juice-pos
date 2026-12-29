import { kioskItemNames, kioskLocalCards, coordinatorCard } from '../../lib/utils/productionOrders';
import { mergeQueueWithLocal } from '../../lib/utils/orderQueueCards';
import assert from 'node:assert/strict';
import { getPendingDedupeKey, normalizePendingTransaction } from '../../lib/utils/offlineQueue';
import {
	clearOfflineSessionSnapshot,
	markManagedCashierSession,
	persistOfflineSessionSnapshot
} from '../../lib/auth/offlineSession';
import type { KioskPosSession } from '../../lib/services/kioskPosSession';
import { queueKioskSale, type KioskPendingSale } from '../../lib/services/kioskSaleOutbox';
import {
	captureOfflineSummary,
	readOfflineSummary,
	readOfflineSummaryScope,
	summarizePendingSales
} from '../../lib/services/offlineSummary';
import {
	readKioskOfflineSession,
	rememberKioskOfflineSession
} from '../../lib/auth/kioskOfflineSession';
import {
	captureOfflineRecords,
	readOfflineRecords,
	clearOfflineRecords
} from '../../lib/services/offlineRecords';
import { MemoryStorage, now, device } from './offlinePosFixture';

export async function checkOfflineSessions() {
	clearOfflineSessionSnapshot(device);
	device.setItem('selectedBranch', 'samarinda');
	markManagedCashierSession(device);
	const kiosk: KioskPosSession = {
		scope: 'operasional',
		branch: 'samarinda' as KioskPosSession['branch'],
		userId: 'cashier-test',
		username: 'Kasir Uji',
		expiresAt: now + 60000,
		catalogExpiresAt: now + 20000,
		pinRequired: false,
		shiftStatus: {
			state: 'open',
			id: 'shift-test',
			openingCash: 0,
			salesSummary: { cashSales: 0, nonCashSales: 0, expectedCash: 0, saleCount: 0 }
		},
		products: [
			{
				id: 'juice',
				nama: 'Jus Uji',
				harga: 10000,
				hargaJumbo: null,
				tipe: 'minuman',
				gambar: '/img/192x192.png',
				deskripsi: 'Menu uji',
				category: null,
				addOns: []
			}
		]
	};
	rememberKioskOfflineSession(kiosk, device, now);
	assert.deepEqual(readKioskOfflineSession(device, now), kiosk);
	assert.equal(
		readKioskOfflineSession(device, now + 20000),
		null,
		'catalog expiry is enforced independently of the session'
	);
	rememberKioskOfflineSession({ ...kiosk, pairedWebSession: true }, device, now);
	assert.equal(
		readKioskOfflineSession(device, now),
		null,
		'paired cookie cannot inherit a different web identity'
	);
	device.setItem('selectedBranch', 'berau');
	rememberKioskOfflineSession(kiosk, device, now);
	assert.equal(
		readKioskOfflineSession(device, now),
		null,
		'branch selection cannot reuse a cached shift from another branch'
	);
	device.setItem('selectedBranch', 'samarinda');
	clearOfflineSessionSnapshot(device);
	assert.equal(
		readKioskOfflineSession(device, now),
		null,
		'logout invalidates the snapshot even if browser storage still holds it'
	);

	{
		const summaryDevice = new MemoryStorage();
		const originalNow = Date.now;
		const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
		Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: summaryDevice });
		Date.now = () => now;
		try {
			clearOfflineSessionSnapshot(summaryDevice);
			summaryDevice.setItem('selectedBranch', 'samarinda');
			persistOfflineSessionSnapshot(
				{ id: 'cashier-test', branch: 'samarinda', role: 'kasir' },
				now + 3_600_000,
				summaryDevice
			);
			const scope = readOfflineSummaryScope();
			assert.ok(scope);
			const totals = { startDate: '2026-06-19', endDate: '2026-06-19', income: 50000 };
			assert.equal(captureOfflineSummary('laporan', scope, new Response('{}')), undefined);
			assert.equal(readOfflineSummary('laporan', scope), null);
			const granted = new Response('{}', { headers: { 'X-Zpos-Offline-Summary': scope.userId } });
			captureOfflineSummary('laporan', scope, granted)?.(totals);
			const summary = readOfflineSummary('laporan', scope);
			assert.ok(summary);
			assert.equal(summary.income, 50000);
			assert.equal(readOfflineSummary('beranda', scope), null);
			assert.equal(readOfflineSummary('laporan', { ...scope, branch: 'berau' }), null);
			assert.equal(readOfflineSummary('laporan', { ...scope, userId: 'other-user' }), null);
			assert.equal(readOfflineSummary('laporan', scope, now + 30 * 60_000), null);

			for (const kind of ['catat', 'struk'] as const) {
				const localCopy = captureOfflineRecords<{ id: string }>(kind);
				localCopy.observe(new Response('{}'));
				localCopy.store([{ id: 'owned-row' }]);
				assert.equal(readOfflineRecords(kind), null);
				const authorized = captureOfflineRecords<{ id: string }>(kind);
				authorized.observe(
					new Response('{}', { headers: { 'X-Zpos-Offline-User': scope.userId } })
				);
				authorized.store([{ id: 'owned-row' }]);
				assert.deepEqual(readOfflineRecords(kind)?.rows, [{ id: 'owned-row' }]);
				assert.equal(readOfflineRecords(kind, now + 30 * 60_000), null);
				summaryDevice.setItem('selectedBranch', 'berau');
				assert.equal(readOfflineRecords(kind), null);
				summaryDevice.setItem('selectedBranch', 'samarinda');
				const late = captureOfflineRecords<{ id: string }>(kind);
				const lateUnobserved = captureOfflineRecords<{ id: string }>(kind);
				const grant = new Response('{}', { headers: { 'X-Zpos-Offline-User': scope.userId } });
				late.observe(grant);
				captureOfflineRecords(kind).observe(new Response('{}', { status: 403 }));
				late.store([{ id: 'authorized-before-denial' }]);
				lateUnobserved.observe(grant);
				lateUnobserved.store([{ id: 'arrived-after-denial' }]);
				assert.equal(readOfflineRecords(kind), null);
				const newGrant = captureOfflineRecords<{ id: string }>(kind);
				newGrant.observe(grant);
				newGrant.store([{ id: 'fresh-authorization' }]);
				captureOfflineRecords(kind).observe(new Response('{}', { status: 503 }));
				assert.deepEqual(readOfflineRecords(kind)?.rows, [{ id: 'fresh-authorization' }]);
			}
			const baseCatat = { id: 'stable-id', sumber: 'catat', queued_catat_user_id: scope.userId };
			const catatKey = getPendingDedupeKey(
				normalizePendingTransaction(baseCatat, { now, branch: 'samarinda' })
			);
			assert.ok(catatKey);
			assert.notEqual(
				catatKey,
				getPendingDedupeKey(normalizePendingTransaction(baseCatat, { now, branch: 'berau' }))
			);
			clearOfflineRecords();

			const localSale: KioskPendingSale = {
				sale: {
					id: 'local-test',
					shiftId: 'shift-test',
					payment: 'tunai',
					cash: 12000,
					customerName: 'Uji',
					qrisConfirmed: false,
					lines: [{ productId: 'juice', qty: 2, unitPrice: 5000, portion: 'reguler', addOnIds: [] }]
				},
				queuedAt: now + 1,
				review: null,
				attempts: 0,
				retryAt: 0
			};
			const localQrisSale: KioskPendingSale = {
				...localSale,
				sale: {
					...localSale.sale,
					id: 'local-qris-test',
					payment: 'qris',
					cash: 10000,
					qrisConfirmed: true
				}
			};
			const deviceSale = {
				...localSale,
				itemNames: kioskItemNames(localSale.sale, kiosk.products)
			};
			const cards = kioskLocalCards([
				deviceSale,
				localQrisSale,
				{ ...localSale, review: 'Konflik' },
				{ ...localQrisSale, sale: { ...localQrisSale.sale, qrisConfirmed: false } }
			]);
			assert.equal(cards.length, 2);
			assert.equal(cards[0].items[0].nama, 'Jus Uji (Reguler)');
			assert.equal(cards[0].nomor_harian, null);
			assert.equal(cards[0].idempotency_key, 'kiosk:local-test');
			const coordinator = coordinatorCard({
				key: cards[0].idempotency_key,
				sequence: 2,
				number: 7,
				customer: 'Uji',
				time: cards[0].waktu,
				completed: null,
				items: cards[0].items
			});
			const merged = mergeQueueWithLocal([], [], [], scope.branch, scope.userId, [
				coordinator,
				cards[0]
			]);
			assert.equal(merged.length, 1);
			assert.equal(merged[0].nomor_harian, 7);
			// The checkout insert can reach subscribers just before the completion update.
			const prepared = {
				...coordinator,
				preparation_state: 'done' as const,
				preparation_completed_at: cards[0].waktu
			};
			const official = {
				...coordinator,
				buku_kas_id: 'ledger',
				transaction_id: 'official',
				metode_bayar: 'tunai',
				nominal: 10000,
				jumlah: 2,
				tanggal_nomor: null,
				preparation_completed_by: null,
				items: []
			};
			const during = mergeQueueWithLocal([official], [], [], scope.branch, scope.userId, [
				prepared,
				cards[0]
			]);
			assert.equal(during.length, 1);
			assert.equal(during[0].transaction_id, 'official');
			assert.equal(during[0].preparation_state, 'done');
			const reopened = mergeQueueWithLocal(
				[{ ...official, preparation_revision: 2 }],
				[],
				[],
				scope.branch,
				scope.userId,
				[prepared]
			);
			assert.equal(reopened[0].preparation_state, 'processing');
			assert.deepEqual(
				summarizePendingSales(
					[
						localSale,
						localSale,
						localQrisSale,
						{
							...localSale,
							sale: { ...localSale.sale, id: 'rejected-test' },
							review: 'Shift berubah'
						}
					],
					summary,
					'shift-test'
				),
				{ count: 2, amount: 20000, reviewCount: 1, estimate: 70000 }
			);
			await assert.rejects(
				() =>
					queueKioskSale(
						{ branch: 'samarinda', userId: 'cashier-test' },
						{ ...localQrisSale.sale, qrisConfirmed: false },
						now + 1
					),
				/Periksa pembayaran QRIS/
			);
			assert.equal(summarizePendingSales([localSale], summary, 'different-shift').count, 0);
			assert.equal(
				summarizePendingSales([{ ...localSale, queuedAt: now + 86_400_000 }], summary).count,
				0
			);
			assert.equal(
				summarizePendingSales([{ ...localSale, queuedAt: now }], summary).estimate,
				null
			);
			assert.equal(summarizePendingSales([{ ...localSale, attempts: 1 }], summary).estimate, null);
			assert.equal(summarizePendingSales([], summary).estimate, null);

			captureOfflineSummary('laporan', scope, new Response('{}', { status: 403 }));
			assert.equal(readOfflineSummary('laporan', scope), null);
			const late = captureOfflineSummary('laporan', scope, granted);
			clearOfflineSessionSnapshot(summaryDevice);
			late?.(totals);
			assert.equal(readOfflineSummaryScope(), null);
			assert.equal(readOfflineSummary('laporan', scope), null);
		} finally {
			Date.now = originalNow;
			if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
			else Reflect.deleteProperty(globalThis, 'localStorage');
		}
	}
}
