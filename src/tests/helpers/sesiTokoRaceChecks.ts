import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { insertSesiTokoRows } from '../../lib/server/services/sesiTokoService';
import type { checkKioskProjection } from './sesiTokoProjectionChecks';
import {
	db,
	drizzleDb,
	session,
	openedIds,
	otherBranchIds,
	otherBranchId,
	siblingBranchId,
	openPayload,
	activeCount,
	openViaPost,
	closeViaPatch,
	expectStatus
} from './sesiTokoFixture';

export async function checkSessionRaces({
	pause
}: Pick<Awaited<ReturnType<typeof checkKioskProjection>>, 'pause'>) {
	// 1. Buka pertama sukses.
	const id1 = `sesi-${randomUUID()}`;
	const first = await insertSesiTokoRows(
		drizzleDb,
		db,
		'berau',
		session,
		undefined,
		openPayload(id1, 50000.4)
	);
	openedIds.push(id1);
	await assert.rejects(() => pause('berau'), /KIOS_SHIFT_STILL_OPEN/);
	await pause('samarinda');
	assert.equal(await activeCount('berau'), 1);
	await db.prepare('DELETE FROM kiosk_shift_cutover WHERE cabang_id=?').bind('samarinda').run();
	assert.equal(first.ok, true);
	assert.equal((first.data[0] as { kas_awal: number }).kas_awal, 50000);
	assert.equal(await activeCount(), 1);
	const closeAt = '2026-10-05T00:10:00.000Z';
	await expectStatus(
		() =>
			closeViaPatch('berau', id1, {
				waktu_tutup: closeAt,
				is_active: false,
				kas_awal: 100,
				waktu_buka: '2026-10-04T00:00:00.000Z',
				created_at: '2026-10-04T00:00:00.000Z',
				cabang_id: 'samarinda',
				kas_akhir: 60000
			}),
		400
	);
	await expectStatus(
		() =>
			closeViaPatch('berau', id1, { waktu_tutup: '2026-10-04T23:59:59.000Z', is_active: false }),
		400
	);
	await expectStatus(
		() => closeViaPatch('samarinda', id1, { waktu_tutup: closeAt, is_active: false }),
		404
	);
	const openingAfterRejectedPatch = (await db
		.prepare(
			`SELECT kas_awal, waktu_buka, is_active FROM sesi_toko WHERE cabang_id = 'berau' AND id = ?`
		)
		.bind(id1)
		.first()) as { kas_awal?: number; waktu_buka?: string; is_active?: number } | null;
	assert.equal(Number(openingAfterRejectedPatch?.kas_awal), 50000);
	assert.equal(openingAfterRejectedPatch?.waktu_buka, '2026-10-05T00:00:00.000Z');
	assert.equal(Number(openingAfterRejectedPatch?.is_active), 1);

	// Close valid hanya sekali; retry sama idempoten, waktu lain tidak menulis ulang histori.
	const closeResponse = await closeViaPatch('berau', id1, {
		waktu_tutup: closeAt,
		is_active: false
	});
	assert.equal(closeResponse.status, 200);
	assert.deepEqual(await closeResponse.json(), { ok: true, duplicate: false });
	const closeRetry = await closeViaPatch('berau', id1, {
		waktu_tutup: closeAt,
		is_active: false
	});
	assert.equal(closeRetry.status, 200);
	assert.deepEqual(await closeRetry.json(), { ok: true, duplicate: true });
	await expectStatus(
		() =>
			closeViaPatch('berau', id1, {
				waktu_tutup: '2026-10-05T00:11:00.000Z',
				is_active: false
			}),
		409
	);
	assert.equal(await activeCount(), 0);

	// Cabang berbeda memiliki invariant aktif masing-masing.
	await insertSesiTokoRows(
		drizzleDb,
		db,
		'samarinda',
		{ ...session, branch: 'samarinda' },
		undefined,
		openPayload(otherBranchId)
	);
	assert.equal(await activeCount('samarinda'), 1);
	await insertSesiTokoRows(
		drizzleDb,
		db,
		'balikpapan',
		{ ...session, branch: 'balikpapan' },
		undefined,
		openPayload(siblingBranchId)
	);
	assert.equal(await activeCount('balikpapan'), 1);

	// Handler HTTP asli juga memetakan kontensi ke satu 200 dan satu 409.
	await db
		.prepare(`UPDATE sesi_toko SET is_active = 0 WHERE cabang_id = 'samarinda' AND id = ?`)
		.bind(otherBranchId)
		.run();
	const httpIdA = `sesi-${randomUUID()}`;
	const httpIdB = `sesi-${randomUUID()}`;
	otherBranchIds.push(httpIdA, httpIdB);
	const httpResults = await Promise.allSettled([
		openViaPost('samarinda', httpIdA),
		openViaPost('samarinda', httpIdB)
	]);
	const httpFulfilled = httpResults.filter(
		(result): result is PromiseFulfilledResult<Response> => result.status === 'fulfilled'
	);
	const httpRejected = httpResults.filter((result) => result.status === 'rejected');
	assert.equal(httpFulfilled.length, 1);
	assert.equal(httpFulfilled[0].value.status, 200);
	assert.equal(httpRejected.length, 1);
	assert.equal((httpRejected[0] as PromiseRejectedResult).reason?.status, 409);
	assert.equal(await activeCount('samarinda'), 1);

	// 2. Dua buka bersamaan: tepat satu aktif, kalah 409 tanpa mutasi.
	// Sesi lama sudah ditutup melalui handler; tidak pernah aktif kembali.
	const idA = `sesi-${randomUUID()}`;
	const idB = `sesi-${randomUUID()}`;
	const results = await Promise.allSettled([
		insertSesiTokoRows(drizzleDb, db, 'berau', session, undefined, openPayload(idA)),
		insertSesiTokoRows(drizzleDb, db, 'berau', session, undefined, openPayload(idB))
	]);
	const fulfilled = results.filter((r) => r.status === 'fulfilled');
	const rejected = results.filter((r) => r.status === 'rejected');
	assert.equal(fulfilled.length + rejected.length, 2);
	assert.equal(await activeCount(), 1);
	for (const r of rejected) {
		assert.equal((r as PromiseRejectedResult).reason?.status, 409);
	}
	assert.equal(rejected.length, 1);
	openedIds.push(idA, idB);

	// 3. Concurrent close CAS: satu snapshot menang, penutupan berbeda kalah 409.
	const activeSession = (await db
		.prepare(`SELECT id FROM sesi_toko WHERE cabang_id = 'berau' AND is_active = 1 LIMIT 1`)
		.first()) as { id?: string } | null;
	assert.ok(activeSession?.id);
	const closeRace = await Promise.allSettled([
		closeViaPatch('berau', activeSession.id, {
			waktu_tutup: '2026-10-05T00:20:00.000Z',
			is_active: false
		}),
		closeViaPatch('berau', activeSession.id, {
			waktu_tutup: '2026-10-05T00:21:00.000Z',
			is_active: false
		})
	]);
	const closeWins = closeRace.filter(
		(result): result is PromiseFulfilledResult<Response> => result.status === 'fulfilled'
	);
	const closeConflicts = closeRace.filter((result) => result.status === 'rejected');
	assert.equal(closeWins.length, 1);
	assert.equal(closeWins[0].value.status, 200);
	assert.equal(closeConflicts.length, 1);
	assert.equal((closeConflicts[0] as PromiseRejectedResult).reason?.status, 409);
	const closedRace = (await db
		.prepare(
			`SELECT kas_awal, is_active, waktu_tutup FROM sesi_toko WHERE cabang_id = 'berau' AND id = ?`
		)
		.bind(activeSession.id)
		.first()) as { kas_awal?: number; is_active?: number; waktu_tutup?: string } | null;
	assert.equal(Number(closedRace?.kas_awal), 50000);
	assert.equal(Number(closedRace?.is_active), 0);
	assert.ok(
		closedRace?.waktu_tutup === '2026-10-05T00:20:00.000Z' ||
			closedRace?.waktu_tutup === '2026-10-05T00:21:00.000Z'
	);
	assert.equal(await activeCount(), 0);

	// 4. Retry ID lama stabil; fingerprint berbeda tidak mengubah sesi.
	const retry = await insertSesiTokoRows(
		drizzleDb,
		db,
		'berau',
		session,
		undefined,
		openPayload(id1)
	);
	assert.equal((retry as { duplicate?: boolean }).duplicate, true);
	await expectStatus(
		() => insertSesiTokoRows(drizzleDb, db, 'berau', session, undefined, openPayload(id1, 60000)),
		409
	);
	const retained = (await db
		.prepare(`SELECT kas_awal FROM sesi_toko WHERE cabang_id = 'berau' AND id = ?`)
		.bind(id1)
		.first()) as { kas_awal?: number } | null;
	assert.equal(Number(retained?.kas_awal), 50000);
	assert.equal(await activeCount(), 0);

	// 5. Validasi: kas negatif/NaN, waktu rusak, multi-baris → 400.
	await expectStatus(
		() =>
			insertSesiTokoRows(
				drizzleDb,
				db,
				'berau',
				session,
				undefined,
				openPayload(`sesi-${randomUUID()}`, -1)
			),
		400
	);
	await expectStatus(
		() =>
			insertSesiTokoRows(
				drizzleDb,
				db,
				'berau',
				session,
				undefined,
				openPayload(`sesi-${randomUUID()}`, Number.NaN)
			),
		400
	);
	await expectStatus(
		() =>
			insertSesiTokoRows(
				drizzleDb,
				db,
				'berau',
				session,
				undefined,
				openPayload(`sesi-${randomUUID()}`, '')
			),
		400
	);
	await expectStatus(
		() =>
			insertSesiTokoRows(drizzleDb, db, 'berau', session, undefined, [
				{ id: `sesi-${randomUUID()}`, kas_awal: 1000, waktu_buka: 'bukan-tanggal' }
			]),
		400
	);
	await expectStatus(
		() =>
			insertSesiTokoRows(drizzleDb, db, 'berau', session, undefined, [
				...openPayload(`sesi-${randomUUID()}`),
				...openPayload(`sesi-${randomUUID()}`)
			]),
		400
	);
	assert.equal(await activeCount(), 0);

	// 6. Setelah semua penutupan, sesi baru dapat dibuka tanpa mengaktifkan histori lama.
	const id2 = `sesi-${randomUUID()}`;
	await insertSesiTokoRows(drizzleDb, db, 'berau', session, undefined, openPayload(id2));
	openedIds.push(id2);
	assert.equal(await activeCount(), 1);
}
