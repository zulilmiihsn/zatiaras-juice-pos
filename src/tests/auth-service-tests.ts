import assert from 'node:assert/strict';
import { requireSessionBranch } from '../lib/server/apiAuth';
import { attemptLogin } from '../lib/server/services/authService';
import { createTestD1 } from './helpers/testD1';
import {
	seedProfil,
	verifyCashierDeviceEnrollment,
	verifyCoordinatedCustomSaleLines,
	verifyCoordinatorActivation,
	verifyKioskCatalogPreparation,
	verifyKioskOfflineCashGrant
} from './helpers/authKioskRouteChecks';
import {
	verifyQuotaLogoutRevocation,
	verifyVerifLoginHttpContract
} from './helpers/authVerifLoginChecks';
import test from 'node:test';

// auth boundary: kontrak negatif login seragam + sukses sesi,
// lewat service yang dipakai route tipis.

test('branch guard tidak menyamarkan kegagalan pembacaan sesi sebagai input cabang invalid', () => {
	const failure = new Error('Pembacaan sesi gagal');
	const authSession: NonNullable<App.Locals['authSession']> = {
		id: 'session-test',
		userId: 'user-test',
		username: 'kasir-test',
		role: 'kasir',
		createdAt: 0,
		expiresAt: 1,
		unlockedPages: [],
		unlockExpiresAt: 0,
		get branch(): never {
			throw failure;
		}
	};
	assert.throws(
		() => requireSessionBranch({ authSession }),
		(error) => error === failure
	);
});

test('kasir mendaftarkan akunnya sendiri; verifier tidak masuk respons browser', async () => {
	await verifyCashierDeviceEnrollment();
});

test('aktivasi koordinator cabang menolak selain pemilik dan memerlukan konfirmasi', async () => {
	await verifyCoordinatorActivation();
});

test('kasir dan pemilik memakai jalur checkout cabang hanya setelah peralihan', async () => {
	const { requiresCoordinatedCheckout } = await import('../lib/server/kiosk/kioskLoginPolicy');
	const { db, close } = await createTestD1();
	try {
		const user = { role: 'kasir', branch: 'balikpapan' };
		const platform = {
			env: {
				DB_BALIKPAPAN_GROUP: db,
				BRANCH_ACCOUNT_MODE: 'backend' as const,
				BRANCH_ACCOUNT_IDENTITY: 'balikpapan' as const
			}
		};
		assert.equal(await requiresCoordinatedCheckout(platform, user), false);
		await db.prepare("INSERT INTO kiosk_shift_cutover(cabang_id) VALUES ('balikpapan')").run();
		assert.equal(await requiresCoordinatedCheckout(platform, user), true);
		assert.equal(await requiresCoordinatedCheckout(platform, { ...user, role: 'pemilik' }), true);
		assert.equal(await requiresCoordinatedCheckout(platform, { ...user, role: 'admin' }), false);
		assert.equal(await requiresCoordinatedCheckout(platform, { ...user, branch: 'berau' }), false);
		assert.equal(
			await requiresCoordinatedCheckout(
				{
					env: {
						...platform.env,
						BRANCH_CUTOVER_STATE: 'paused'
					}
				},
				user
			),
			false
		);
		assert.equal(
			await requiresCoordinatedCheckout({ env: { DB_BALIKPAPAN_GROUP: db } }, user),
			false
		);
		const quota = {
			env: {
				...platform.env,
				DB_BALIKPAPAN_GROUP: {
					prepare() {
						throw new Error('D1_ERROR: daily read limit exceeded');
					}
				} as unknown as typeof db
			}
		};
		assert.equal(await requiresCoordinatedCheckout(quota, user), true);
		await db.prepare("DELETE FROM kiosk_shift_cutover WHERE cabang_id='balikpapan'").run();
		assert.equal(await requiresCoordinatedCheckout(platform, user), false);
	} finally {
		await close();
	}
});

test('hanya pemilik menyiapkan katalog harga untuk cabangnya beserta kategori dan foto', async () => {
	await verifyKioskCatalogPreparation();
});

test('penjualan koordinator menerima item kustom valid dan menolak payload campuran', async () => {
	await verifyCoordinatedCustomSaleLines();
});

test('sesi kios meneruskan offlineCashGrant 24 jam valid dan menolak grant tidak cocok', async () => {
	await verifyKioskOfflineCashGrant();
});

test('login membedakan kuota baca profil dari kesalahan DB biasa setelah rate limit lolos', async () => {
	for (const [message, expected] of [
		['D1_ERROR: daily read limit exceeded', 503],
		['D1_ERROR: database unavailable', 500]
	] as const) {
		const { db, close } = await createTestD1();
		try {
			const wrapped = {
				prepare(sql: string) {
					if (/\bfrom\s+[`"]?profil\b/i.test(sql)) throw new Error(message);
					return db.prepare(sql);
				},
				batch: db.batch.bind(db)
			};
			const result = await attemptLogin(
				{ env: { DB_SAMARINDA_GROUP: wrapped } } as never,
				{ username: 'kasir', password: 'fixture', branch: 'samarinda' },
				'10.9.0.1'
			);
			assert.equal(result.status, expected);
			assert.equal(result.sessionId, undefined);
			assert.equal(result.body.success, false);
			assert.equal(result.body.code, expected === 503 ? 'SERVICE_UNAVAILABLE' : 'SERVER_ERROR');
			assert.equal(
				result.headers?.['x-kiosk-login'],
				expected === 503 ? 'd1-daily-limit' : undefined
			);
		} finally {
			await close();
		}
	}
});

test('kuota tulis sesi memicu mode kios hanya setelah password benar', async () => {
	const { db, close } = await createTestD1();
	try {
		const password = crypto.randomUUID();
		await seedProfil(db, 'kasir', password, 'kasir');
		const platform = {
			env: {
				DB_SAMARINDA_GROUP: {
					prepare(sql: string) {
						if (/INSERT INTO auth_sessions/i.test(sql))
							throw new Error('D1_ERROR: daily write limit exceeded');
						return db.prepare(sql);
					},
					batch: db.batch.bind(db)
				}
			}
		} as never;
		const attempt = (value: string) =>
			attemptLogin(
				platform,
				{ branch: 'samarinda', username: 'kasir', password: value },
				'10.9.0.2'
			);
		assert.equal((await attempt('invalid')).headers?.['x-kiosk-login'], undefined);
		assert.equal((await attempt(password)).headers?.['x-kiosk-login'], 'd1-daily-limit');
		const { parseSessionBranch } = await import('../lib/server/authSessionReader');
		const { parseKioskSession } = await import('../lib/server/kiosk/kioskSession');
		const sid = crypto.randomUUID();
		const cookie = `operasional:samarinda:${sid}`;
		assert.equal(parseSessionBranch(cookie), null);
		assert.deepEqual(parseKioskSession(cookie), { branch: 'samarinda', sid });
	} finally {
		await close();
	}
});

// 1. Sukses: 200 + sessionId + cookie payload user.
await test('logout saat kuota D1 habis mencabut akses koordinator dan menghapus cookie', async () => {
	await verifyQuotaLogoutRevocation();
});

{
	const { db, close } = await createTestD1();
	try {
		await seedProfil(db, 'owner', 'Rahasia42', 'pemilik');
		const result = await attemptLogin(
			{ env: { DB_SAMARINDA_GROUP: db } } as never,
			{ username: 'owner', password: 'Rahasia42', branch: 'samarinda' },
			'10.9.0.1'
		);
		assert.equal(result.status, 200);
		assert.equal((result.body as { success: boolean }).success, true);
		assert.ok(result.sessionId);
		assert.equal(((result.body as { user: { role: string } }).user || {}).role, 'pemilik');
	} finally {
		await close();
	}
}

// 2. User tak dikenal vs password salah: pesan + kode SERAGAM (anti-enumeration).
{
	const { db, close } = await createTestD1();
	try {
		await seedProfil(db, 'owner', 'Rahasia42', 'pemilik');
		const platform = { env: { DB_SAMARINDA_GROUP: db } } as never;
		const unknown = await attemptLogin(
			platform,
			{ username: 'hantu', password: 'Rahasia42', branch: 'samarinda' },
			'10.9.0.2'
		);
		const wrong = await attemptLogin(
			platform,
			{ username: 'owner', password: 'Salah99', branch: 'samarinda' },
			'10.9.0.2'
		);
		for (const r of [unknown, wrong]) {
			assert.equal(r.status, 401);
			assert.deepEqual(r.body, {
				success: false,
				code: 'INVALID_CREDENTIALS',
				message: 'Username atau password salah.'
			});
			assert.equal(r.sessionId, undefined);
		}
	} finally {
		await close();
	}
}

// 3. Role unknown di DB: fail-closed 401 seragam, tanpa sesi.
{
	const { db, close } = await createTestD1();
	try {
		await seedProfil(db, 'aneh', 'Rahasia42', 'superadmin');
		const result = await attemptLogin(
			{ env: { DB_SAMARINDA_GROUP: db } } as never,
			{ username: 'aneh', password: 'Rahasia42', branch: 'samarinda' },
			'10.9.0.3'
		);
		assert.equal(result.status, 401);
		assert.equal((result.body as { code: string }).code, 'INVALID_CREDENTIALS');
		assert.equal(result.sessionId, undefined);
	} finally {
		await close();
	}
}

// 4. Field kosong + cabang invalid: 400.
{
	const { db, close } = await createTestD1();
	try {
		const platform = { env: { DB_SAMARINDA_GROUP: db } } as never;
		const empty = await attemptLogin(
			platform,
			{ username: '', password: '', branch: 'samarinda' },
			'10.9.0.4'
		);
		assert.equal(empty.status, 400);
		assert.equal((empty.body as { code: string }).code, 'VALIDATION_ERROR');
		const badBranch = await attemptLogin(
			platform,
			{ username: 'x', password: 'y', branch: 'atlantis' },
			'10.9.0.4'
		);
		assert.equal(badBranch.status, 400);
		assert.equal((badBranch.body as { code: string }).code, 'INVALID_BRANCH');
	} finally {
		await close();
	}
}

console.log('auth-service: ok');

await test('login rejects nontext credentials and malformed branch values before database access', async () => {
	for (const patch of [
		{ username: 1 },
		{ username: ['owner'] },
		{ username: { toString: 'invalid' } },
		{ password: 42 },
		{ password: [] },
		{ password: { toString: 'invalid' } },
		{ branch: ['samarinda'] },
		{ branch: { toString: 'invalid' } }
	]) {
		const result = await attemptLogin(
			undefined,
			{ username: 'owner', password: 'Rahasia42', branch: 'samarinda', ...patch },
			'10.9.0.5'
		);
		assert.equal(result.status, 400);
		assert.equal(result.sessionId, undefined);
	}
});

await test('POST /api/veriflogin mengembalikan Content-Type application/json dan code SERVICE_UNAVAILABLE pada 503 D1 daily limit', async () => {
	await verifyVerifLoginHttpContract();
});
