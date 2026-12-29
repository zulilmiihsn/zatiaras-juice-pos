import assert from 'node:assert/strict';
import { mock } from 'node:test';
import bcrypt from 'bcryptjs';
import { branchContext, type BranchContext } from '../../lib/server/branchResolver';
import { DomainError } from '../../lib/server/domainError';
import { hashPin } from '../../lib/server/pinHash';
import {
	changePinForBranch,
	resetPinWithOwnerPasswordForBranch,
	verifyPinForBranch
} from '../../lib/server/services/pinService';
import {
	createAuthSession,
	deleteAuthSession,
	getAuthSession
} from '../../lib/server/sessionStore';
import { PROTECTED_PAGES, requirePageAccess } from '../../lib/server/pageAccess';
import { GET as PIN_STATUS, POST as VERIFY_PIN } from '../../routes/api/pin/verify/+server';
import { POST as RESET_PIN_POST } from '../../routes/api/pin/+server';
import { createTestD1 } from './testD1';

export const pinSessionFor = (role: 'kasir' | 'pemilik', id: string) => ({
	id,
	userId: `user-${id}`,
	username: role,
	role,
	branch: 'samarinda' as const,
	createdAt: 0,
	expiresAt: Date.now() + 60_000,
	unlockedPages: [] as string[],
	unlockExpiresAt: 0
});

export async function seedPinPengaturan(
	db: { prepare: (sql: string) => { bind: (...a: unknown[]) => { run: () => Promise<unknown> } } },
	pin: string | null,
	pinHash: string | null
) {
	await db
		.prepare(
			`INSERT INTO pengaturan (id, cabang_id, kunci, pin, pin_hash, nilai, updated_at)
			 VALUES (?, ?, NULL, ?, ?, NULL, ?)
			 ON CONFLICT(id) DO UPDATE SET pin = excluded.pin, pin_hash = excluded.pin_hash`
		)
		.bind('pengaturan-samarinda', 'samarinda', pin, pinHash, new Date().toISOString())
		.run();
}

// Satu verifikasi membuka seluruh halaman selama tepat 60 detik pada sesi yang sama.
export async function runPinUnlockWindowChecks(branch: BranchContext): Promise<void> {
	mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-24T04:00:00.000Z') });
	const { db, close } = await createTestD1();
	try {
		await seedPinPengaturan(db, null, await hashPin('2580'));
		await db
			.prepare('UPDATE pengaturan SET halaman_terkunci = ? WHERE cabang_id = ? AND kunci IS NULL')
			.bind(JSON.stringify(PROTECTED_PAGES), branch)
			.run();
		await db
			.prepare(
				`INSERT INTO profil (id, cabang_id, role, username, password)
				 VALUES ('pin-kasir', 'samarinda', 'kasir', 'pin-kasir', 'fixture'),
				 ('pin-kasir-berau', 'berau', 'kasir', 'pin-kasir-berau', 'fixture')`
			)
			.run();
		await db
			.prepare(
				`INSERT INTO pengaturan (id, cabang_id, kunci, pin_hash, halaman_terkunci)
				 SELECT 'pin-settings-berau', 'berau', NULL, pin_hash, halaman_terkunci
				 FROM pengaturan WHERE cabang_id = ? AND kunci IS NULL`
			)
			.bind(branch)
			.run();
		const platform = {
			env: { DB_SAMARINDA_GROUP: db, DB_BERAU_GROUP: db }
		} as unknown as App.Platform;
		const payload = {
			branch: 'samarinda' as const,
			userId: 'pin-kasir',
			username: 'pin-kasir',
			role: 'kasir'
		};
		const session = await createAuthSession(platform, payload);
		const other = await createAuthSession(platform, payload);
		const otherBranch = await createAuthSession(platform, {
			...payload,
			branch: 'berau',
			userId: 'pin-kasir-berau',
			username: 'pin-kasir-berau'
		});
		const verifiedAt = Date.now();
		const response = await VERIFY_PIN({
			platform,
			locals: { authSession: session },
			request: new Request('http://localhost/api/pin/verify', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ pin: '2580', page: 'beranda' })
			})
		} as never);
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), {
			ok: true,
			expiresAt: verifiedAt + 60_000,
			expiresInMs: 60_000
		});
		const reload = async () => {
			const current = await getAuthSession(platform, session.id);
			assert.ok(current);
			return current;
		};
		const status = async (authSession: Awaited<ReturnType<typeof reload>> | null, query = '') =>
			PIN_STATUS({
				locals: { authSession },
				url: new URL(`http://localhost/api/pin/verify${query}`)
			} as never);
		const currentStatus = await status(await reload());
		assert.equal(currentStatus.headers.get('Cache-Control'), 'no-store');
		assert.deepEqual(await currentStatus.json(), {
			ok: true,
			expiresAt: verifiedAt + 60_000,
			expiresInMs: 60_000
		});
		assert.deepEqual(await (await status(other)).json(), {
			ok: true,
			expiresAt: 0,
			expiresInMs: 0
		});
		for (const [current, query, expected] of [
			[null, '', 401],
			[{ ...session, role: 'pemilik' }, '', 403],
			[{ ...session, role: 'staff' }, '', 403],
			[session, '?branch=berau', 403]
		] as const) {
			await assert.rejects(
				status(current, query),
				(error: unknown) => (error as { status?: number }).status === expected
			);
		}
		for (const page of PROTECTED_PAGES)
			assert.deepEqual(await requirePageAccess(db, await reload(), page), {
				offlineSummary: false
			});
		assert.deepEqual(await requirePageAccess(db, { ...session, role: 'pemilik' }, 'laporan'), {
			offlineSummary: true
		});
		assert.equal((await getAuthSession(platform, other.id))?.unlockExpiresAt, 0);
		await assert.rejects(
			requirePageAccess(db, other, 'laporan'),
			(error: unknown) => (error as { status?: number }).status === 403
		);
		await assert.rejects(
			requirePageAccess(db, otherBranch, 'laporan'),
			(error: unknown) => (error as { status?: number }).status === 403
		);
		mock.timers.tick(59_999);
		for (const page of PROTECTED_PAGES) await requirePageAccess(db, await reload(), page);
		assert.deepEqual(await (await status(await reload())).json(), {
			ok: true,
			expiresAt: verifiedAt + 60_000,
			expiresInMs: 1
		});
		assert.equal((await reload()).unlockExpiresAt, verifiedAt + 60_000);
		const wrong = await verifyPinForBranch(platform, branch, await reload(), '9999', 'laporan');
		assert.equal(wrong.ok, false);
		if (!wrong.ok) assert.equal(wrong.status, 403);
		const wrongRouteRes = await VERIFY_PIN({
			platform,
			locals: { authSession: await reload() },
			request: new Request('http://localhost/api/pin/verify', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ pin: '9999', page: 'laporan' })
			})
		} as never);
		assert.equal(wrongRouteRes.status, 403);
		assert.deepEqual(await wrongRouteRes.json(), {
			success: false,
			ok: false,
			code: 'FORBIDDEN',
			message: 'PIN salah'
		});
		assert.equal((await reload()).unlockExpiresAt, verifiedAt + 60_000);
		mock.timers.tick(1);
		assert.deepEqual(await (await status(await reload())).json(), {
			ok: true,
			expiresAt: 0,
			expiresInMs: 0
		});
		for (const page of PROTECTED_PAGES) {
			await assert.rejects(
				requirePageAccess(db, await reload(), page),
				(error: unknown) => (error as { status?: number }).status === 403
			);
		}
		const renewed = await verifyPinForBranch(platform, branch, await reload(), '2580', 'catat');
		assert.deepEqual(renewed, { ok: true, expiresAt: verifiedAt + 120_000 });
		const current = await reload();
		const concurrent = await Promise.all([
			verifyPinForBranch(platform, branch, current, '2580', 'laporan'),
			verifyPinForBranch(platform, branch, current, '2580', 'pengaturan')
		]);
		assert.deepEqual(concurrent, [renewed, renewed]);
		assert.deepEqual((await reload()).unlockedPages, [...PROTECTED_PAGES]);
		assert.equal(
			(await verifyPinForBranch(platform, branchContext('berau'), otherBranch, '2580', 'catat')).ok,
			true
		);
		await changePinForBranch(platform, branch, { ...session, role: 'pemilik' }, '2580', '9753');
		assert.deepEqual(await (await status(await reload())).json(), {
			ok: true,
			expiresAt: 0,
			expiresInMs: 0
		});
		for (const page of PROTECTED_PAGES) {
			await assert.rejects(
				requirePageAccess(db, await reload(), page),
				(error: unknown) => (error as { status?: number }).status === 403
			);
		}
		const otherBranchAfterChange = await getAuthSession(platform, otherBranch.id);
		assert.ok(otherBranchAfterChange);
		for (const page of PROTECTED_PAGES) await requirePageAccess(db, otherBranchAfterChange, page);
		await deleteAuthSession(platform, session.id);
		assert.equal(await getAuthSession(platform, session.id), null);
	} finally {
		mock.timers.reset();
		await close();
	}
}

// 9. Reset PIN via password pemilik + sinkron koordinator saat cabang memakai kiosk_shift_cutover.
export async function runPinOwnerResetChecks(branch: BranchContext): Promise<void> {
	const { db, close } = await createTestD1();
	try {
		await seedPinPengaturan(db, null, await hashPin('5678'));
		const ownerSession = pinSessionFor('pemilik', 'reset-owner');
		const ownerPasswordHash = await bcrypt.hash('rahasia-pemilik', 4);
		await db
			.prepare('INSERT INTO profil(id,cabang_id,username,password,role) VALUES(?,?,?,?,?)')
			.bind(ownerSession.userId, 'samarinda', 'pemilik', ownerPasswordHash, 'pemilik')
			.run();
		await db
			.prepare('INSERT INTO kiosk_shift_cutover(cabang_id) VALUES(?)')
			.bind('samarinda')
			.run();

		const syncedCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
		let coordinatorMode: 'reset' | 'conflict' | 'unavailable' = 'reset';
		const platform = {
			env: {
				DB_SAMARINDA_GROUP: db,
				REALTIME_HUB: {
					idFromName: (name: string) => name,
					get: () => ({
						fetch: async (request: Request) => {
							const body = (await request.json()) as Record<string, unknown>;
							syncedCalls.push({ path: new URL(request.url).pathname, body });
							if (coordinatorMode === 'unavailable') return new Response(null, { status: 503 });
							return Response.json({ status: coordinatorMode });
						}
					})
				}
			}
		};

		// Role kasir ditolak 403.
		await assert.rejects(
			resetPinWithOwnerPasswordForBranch(
				platform as never,
				branch,
				pinSessionFor('kasir', 'reset-kasir'),
				'rahasia-pemilik',
				'2468'
			),
			(err: unknown) => err instanceof DomainError && err.status === 403
		);

		// Password pemilik salah -> 400 (tidak memicu logout) + tercatat audit pin.reset.failed.
		await assert.rejects(
			resetPinWithOwnerPasswordForBranch(
				platform as never,
				branch,
				ownerSession,
				'salah-password',
				'2468'
			),
			(err: unknown) =>
				err instanceof DomainError &&
				err.status === 400 &&
				err.message === 'Password akun pemilik tidak cocok'
		);
		const failedAudit = (await db
			.prepare(
				"SELECT COUNT(*) AS n FROM audit_logs WHERE cabang_id = ? AND action = 'pin.reset.failed'"
			)
			.bind('samarinda')
			.first()) as { n: number };
		assert.equal(failedAudit.n, 1);

		// PIN lemah ditolak 400.
		await assert.rejects(
			resetPinWithOwnerPasswordForBranch(
				platform as never,
				branch,
				ownerSession,
				'rahasia-pemilik',
				'1234'
			),
			(err: unknown) => err instanceof DomainError && err.status === 400
		);

		// Koordinator tidak tersedia -> gagal 503 tanpa mengubah D1 (tetap konsisten).
		coordinatorMode = 'unavailable';
		await assert.rejects(
			resetPinWithOwnerPasswordForBranch(
				platform as never,
				branch,
				ownerSession,
				'rahasia-pemilik',
				'2468'
			),
			(err: unknown) => err instanceof DomainError && err.status === 503
		);
		assert.equal(
			(
				await verifyPinForBranch(
					platform as never,
					branch,
					pinSessionFor('kasir', 'v-old'),
					'5678',
					'laporan'
				)
			).ok,
			true
		);

		// Reset sukses saat koordinator mereset PIN shift -> D1 & DO sama-sama tersinkron.
		coordinatorMode = 'reset';
		const resetRes = await RESET_PIN_POST({
			request: new Request('http://localhost/api/pin', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ ownerPassword: 'rahasia-pemilik', newPin: '2468' })
			}),
			platform: platform as never,
			locals: { authSession: ownerSession }
		} as never);
		assert.deepEqual(await resetRes.json(), { ok: true, pinConfigured: true });
		assert.equal(syncedCalls.at(-1)?.path, '/owner/shift-pin-reset');
		assert.equal(syncedCalls.at(-1)?.body.newPin, '2468');
		assert.equal(
			(
				await verifyPinForBranch(
					platform as never,
					branch,
					pinSessionFor('kasir', 'v-new'),
					'2468',
					'laporan'
				)
			).ok,
			true
		);

		// Ganti PIN (PATCH) saat cabang memakai kiosk_shift_cutover dan koordinator 'conflict' (unlocked) tetap sukses.
		coordinatorMode = 'conflict';
		const changeRes = await changePinForBranch(
			platform as never,
			branch,
			ownerSession,
			'2468',
			'7531'
		);
		assert.deepEqual(changeRes, { ok: true, pinConfigured: true });
		assert.equal(
			(
				await verifyPinForBranch(
					platform as never,
					branch,
					pinSessionFor('kasir', 'v-new2'),
					'7531',
					'laporan'
				)
			).ok,
			true
		);
	} finally {
		await close();
	}
}
