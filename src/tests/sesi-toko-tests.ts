import assert from 'node:assert/strict';
import { openCoordinatedShift } from '../lib/server/kiosk/coordinatedShift';
import { checkKioskProjection } from './helpers/sesiTokoProjectionChecks';
import { checkKioskCatalogAndClose } from './helpers/sesiTokoCatalogChecks';
import { checkSessionRaces } from './helpers/sesiTokoRaceChecks';
import {
	checkOwnerCoordinator,
	checkVerifiedPinForwarding
} from './helpers/sesiTokoCoordinatorChecks';
import { db, close, openedIds, otherBranchIds, siblingBranchId } from './helpers/sesiTokoFixture';

// Identitas akun sama, tetapi dua HP mengirim ID operasi berbeda.
const memory = new Map<string, unknown>();
const tx = {
	get: async <T>(key: string) => memory.get(key) as T | undefined,
	put: async <T>(key: string, value: T) => {
		memory.set(key, value);
	}
};
const firstOpen = { id: 'hp1', userId: 'kasir', openingCash: 100000, openedAt: 1000 };
assert.equal((await openCoordinatedShift(tx, firstOpen)).status, 'uninitialized');
memory.set('shift:active', null);
assert.equal((await openCoordinatedShift(tx, firstOpen)).status, 'opened');
assert.equal((await openCoordinatedShift(tx, { ...firstOpen, id: 'hp2' })).status, 'already-open');
assert.equal(
	(await openCoordinatedShift(tx, { ...firstOpen, id: 'hp2', openingCash: 20000 })).status,
	'conflict'
);
assert.equal((await openCoordinatedShift(tx, { ...firstOpen, openedAt: 2000 })).status, 'replayed');
assert.equal((await openCoordinatedShift(tx, { ...firstOpen, openingCash: 0 })).status, 'conflict');
assert.equal(memory.get('projection:tail'), 1, 'one event for the shared shift');
assert.ok(memory.has('shift:request:hp1') && memory.has('shift:request:hp2'));
memory.set('shift:active', null);
assert.equal((await openCoordinatedShift(tx, { ...firstOpen, id: 'hp2' })).status, 'replayed');
assert.equal(memory.get('shift:active'), null, 'a delayed replay cannot reopen the shop');

try {
	const kioskProjectionState = await checkKioskProjection();
	await checkKioskCatalogAndClose(kioskProjectionState);
	await checkSessionRaces(kioskProjectionState);

	console.log('sesi-toko: all assertions passed');
} finally {
	for (const id of openedIds) {
		if (!id) continue;
		await db.prepare(`DELETE FROM sesi_toko WHERE cabang_id = 'berau' AND id = ?`).bind(id).run();
	}
	for (const id of otherBranchIds) {
		await db
			.prepare(`DELETE FROM sesi_toko WHERE cabang_id = 'samarinda' AND id = ?`)
			.bind(id)
			.run();
	}
	await db
		.prepare(`DELETE FROM sesi_toko WHERE cabang_id = 'balikpapan' AND id = ?`)
		.bind(siblingBranchId)
		.run();
	await close();
}

// Dashboard pemilik reads and changes a fenced shift via the same authority as the kiosk.

await checkOwnerCoordinator();

// Kasir yang sudah lolos modal PIN web (unlockedPages berisi 'beranda') meneruskan
// pinVerifiedByWebSession=true ke koordinator agar tidak diminta PIN dua kali.

await checkVerifiedPinForwarding();
