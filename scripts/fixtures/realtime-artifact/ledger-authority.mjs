import test from 'node:test';
import assert from 'node:assert/strict';

export async function ledgerAuthorityTests({ databases, actors, snapshot, request, row, repair }) {
	await test('compiled native ledger HTTP: live unknown/deleted/wrong-profile/expired/revoked authority cannot be supplied by body', async () => {
		const db = databases.DB_SAMARINDA_GROUP,
			actor = actors.samarinda;
		const mutations = [
			["UPDATE profil SET role='supervisor' WHERE id=?", actor.id],
			['DELETE FROM profil WHERE id=?', actor.id],
			["UPDATE profil SET cabang_id='balikpapan' WHERE id=?", actor.id],
			['UPDATE auth_sessions SET expires_at=0 WHERE id=?', actor.sid],
			['DELETE FROM auth_sessions WHERE id=?', actor.sid]
		];
		for (const [sql, value] of mutations) {
			try {
				await db.prepare(sql).bind(value).run();
				const before = await snapshot();
				const denied = await request('samarinda', 'POST', '/api/buku-kas', {
					role: 'pemilik',
					payload: row('owned-http-invalid-authority')
				});
				assert.equal(denied.status, 401);
				assert.doesNotMatch(denied.body, /SELECT|auth_sessions|database_id/);
				assert.deepEqual(await snapshot(), before);
			} finally {
				await repair('samarinda');
			}
		}
	});
	await test('compiled native ledger HTTP: cashier/PIN live unlock, expired/corrupt unlock and PATCH role fence', async () => {
		const db = databases.DB_SAMARINDA_GROUP,
			actor = actors.samarinda;
		const shiftId = 'owned-ledger-active-shift';
		const shiftOpenedAt = '2026-07-01T11:00:00.000Z';
		const shiftRow = (id) => row(id, { id_sesi_toko: shiftId });
		const settings = await db
			.prepare(
				"SELECT id,pin_hash,halaman_terkunci FROM pengaturan WHERE cabang_id='samarinda' AND kunci IS NULL LIMIT 1"
			)
			.first();
		const settingId = settings?.id ?? 900005;
		try {
			await db
				.prepare("UPDATE profil SET role='kasir' WHERE id=? AND cabang_id='samarinda'")
				.bind(actor.id)
				.run();
			if (!settings)
				await db
					.prepare(
						"INSERT INTO pengaturan(id,cabang_id,pin_hash,halaman_terkunci)VALUES(?,'samarinda',NULL,'[]')"
					)
					.bind(settingId)
					.run();
			const beforeShift = await snapshot();
			const unscoped = await request('samarinda', 'POST', '/api/buku-kas', {
				payload: row('owned-http-no-shift')
			});
			assert.equal(unscoped.status, 409, unscoped.body);
			assert.equal(
				JSON.parse(unscoped.body).message,
				'Kasir hanya dapat mencatat pada shift aktif.'
			);
			assert.deepEqual(await snapshot(), beforeShift);
			await db
				.prepare(
					"INSERT INTO sesi_toko(id,cabang_id,waktu_buka,kas_awal,is_active) VALUES(?,'samarinda',?,0,1)"
				)
				.bind(shiftId, shiftOpenedAt)
				.run();
			const allowed = await request('samarinda', 'POST', '/api/buku-kas', {
				payload: shiftRow('owned-http-cashier')
			});
			assert.equal(allowed.status, 200, allowed.body);
			await db
				.prepare(
					"UPDATE pengaturan SET pin_hash='unusable-fixture-pin-hash',halaman_terkunci='[\"catat\"]' WHERE id=? AND cabang_id='samarinda'"
				)
				.bind(settingId)
				.run();
			let before = await snapshot();
			const locked = await request('samarinda', 'POST', '/api/buku-kas', {
				payload: shiftRow('owned-http-locked')
			});
			assert.equal(locked.status, 403);
			assert.equal(JSON.parse(locked.body).message, 'PIN_REQUIRED');
			assert.equal(
				(
					await request('samarinda', 'PATCH', '/api/buku-kas', {
						where: { id: 'owned-http-canonical-samarinda' },
						payload: { revision: 1, nominal: 500 }
					})
				).status,
				403
			);
			assert.deepEqual(await snapshot(), before);
			await db
				.prepare(
					'UPDATE auth_sessions SET unlocked_pages=\'["catat"]\',unlock_expires_at=? WHERE id=?'
				)
				.bind(Number.MAX_SAFE_INTEGER, actor.sid)
				.run();
			assert.equal(
				(
					await request('samarinda', 'POST', '/api/buku-kas', {
						payload: shiftRow('owned-http-unlocked')
					})
				).status,
				200
			);
			before = await snapshot();
			await db
				.prepare('UPDATE auth_sessions SET unlock_expires_at=0 WHERE id=?')
				.bind(actor.sid)
				.run();
			assert.equal(
				(
					await request('samarinda', 'POST', '/api/buku-kas', {
						payload: shiftRow('owned-http-expired-unlock')
					})
				).status,
				403
			);
			await db
				.prepare(
					"UPDATE auth_sessions SET unlocked_pages='not-json',unlock_expires_at=? WHERE id=?"
				)
				.bind(Number.MAX_SAFE_INTEGER, actor.sid)
				.run();
			assert.equal(
				(
					await request('samarinda', 'POST', '/api/buku-kas', {
						payload: shiftRow('owned-http-corrupt-unlock')
					})
				).status,
				403
			);
			assert.deepEqual(await snapshot(), before);
		} finally {
			if (settings)
				await db
					.prepare(
						"UPDATE pengaturan SET pin_hash=?,halaman_terkunci=? WHERE id=? AND cabang_id='samarinda'"
					)
					.bind(settings.pin_hash, settings.halaman_terkunci, settingId)
					.run();
			else
				await db
					.prepare("DELETE FROM pengaturan WHERE id=? AND cabang_id='samarinda'")
					.bind(settingId)
					.run();
			await db
				.prepare(
					"UPDATE sesi_toko SET is_active=0,waktu_tutup=? WHERE id=? AND cabang_id='samarinda'"
				)
				.bind('2026-07-01T13:00:00.000Z', shiftId)
				.run();
			await repair('samarinda');
		}
	});
}
