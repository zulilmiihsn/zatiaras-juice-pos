import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import {
	GET as getSession,
	PATCH as closeSessionPatch,
	POST as openSessionPost,
	PUT as resetShiftPinPut
} from '../../routes/api/sesi-toko/+server';
import { createTestD1 } from './testD1';
import { session } from './sesiTokoFixture';

export async function checkOwnerCoordinator() {
	const { db, close } = await createTestD1();
	const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
	let unavailable = false;
	let resetBudgetAllowed = true;
	const active = {
		state: 'open',
		id: 'kiosk-active',
		openingCash: 12000,
		salesSummary: { cashSales: 5000, nonCashSales: 7000, expectedCash: 17000, saleCount: 2 }
	};
	const env = {
		DB_BERAU_GROUP: db,
		REALTIME_HUB: {
			idFromName: (name: string) => name,
			get: (name: unknown) => ({
				fetch: async (request: Request) => {
					const path = new URL(request.url).pathname;
					if (path === '/rate-limit') {
						assert.equal(name, 'berau');
						assert.equal(
							((await request.json()) as { identifier: string }).identifier,
							`shift-pin-reset:user:${session.userId}`
						);
						return Response.json({ allowed: resetBudgetAllowed });
					}
					assert.equal(name, 'cashier:berau');
					const body = (await request.json()) as Record<string, unknown>;
					calls.push({ path, body });
					if (unavailable) return new Response(null, { status: 503 });
					if (path === '/owner/shift-status')
						return Response.json({ shift: active, pinRequired: true });
					if (path === '/owner/shift-pin-reset') return Response.json({ status: 'reset' });
					if (body.pin !== '9876') return Response.json({ status: 'policy-blocked' });
					return Response.json({ status: path === '/owner/shift-open' ? 'opened' : 'closed' });
				}
			})
		}
	};
	const event = (method: string, body?: object, role = 'pemilik', branch?: string) => {
		const url = new URL('https://test.invalid/api/sesi-toko?control=1');
		if (branch) url.searchParams.set('branch', branch);
		return {
			url,
			request: new Request(url, { method, body: body && JSON.stringify(body) }),
			locals: { authSession: { ...session, role } },
			platform: { env }
		} as unknown as Parameters<typeof getSession>[0];
	};
	try {
		assert.deepEqual(await (await getSession(event('GET'))).json(), { source: 'd1' });
		assert.equal(calls.length, 0);
		await db.prepare("INSERT INTO kiosk_shift_cutover(cabang_id) VALUES ('berau')").run();
		assert.deepEqual(await (await getSession(event('GET'))).json(), {
			source: 'kiosk',
			shift: active,
			pinRequired: true
		});
		await assert.rejects(async () => getSession(event('GET', undefined, 'pemilik', 'samarinda')), {
			status: 403
		});
		await assert.rejects(
			async () => closeSessionPatch(event('PATCH', { id: 'kiosk-active' }, 'kasir')),
			{ status: 403 }
		);
		await assert.rejects(
			async () => closeSessionPatch(event('PATCH', { id: 'kiosk-active', pin: '0000' })),
			{ status: 403 }
		);
		assert.equal(
			(
				await closeSessionPatch(
					event('PATCH', { id: 'kiosk-active', pin: '9876', userId: 'forged' })
				)
			).status,
			200
		);
		assert.deepEqual(calls.at(-1), {
			path: '/owner/shift-close',
			body: { branch: 'berau', actorId: session.userId, id: 'kiosk-active', pin: '9876' }
		});
		assert.equal(
			(await openSessionPost(event('POST', { id: 'new-shift', openingCash: 12000, pin: '9876' })))
				.status,
			200
		);
		assert.deepEqual(calls.at(-1), {
			path: '/owner/shift-open',
			body: {
				branch: 'berau',
				actorId: session.userId,
				id: 'new-shift',
				openingCash: 12000,
				pin: '9876'
			}
		});
		const password = 'Owner-fixture-password';
		await db
			.prepare('INSERT INTO profil(id,cabang_id,username,password,role) VALUES(?,?,?,?,?)')
			.bind(session.userId, 'berau', session.username, await bcrypt.hash(password, 4), 'pemilik')
			.run();
		const countBeforeReset = calls.length;
		const resetBody = { password, newPin: '6825', actorId: 'forged' };
		await assert.rejects(async () => resetShiftPinPut(event('PUT', resetBody, 'kasir')), {
			status: 403
		});
		await assert.rejects(
			async () => resetShiftPinPut(event('PUT', resetBody, 'pemilik', 'samarinda')),
			{
				status: 403
			}
		);
		await assert.rejects(
			async () => resetShiftPinPut(event('PUT', { ...resetBody, password: 'wrong-password' })),
			{ status: 403 }
		);
		await assert.rejects(
			async () => resetShiftPinPut(event('PUT', { ...resetBody, newPin: '1111' })),
			{
				status: 400
			}
		);
		resetBudgetAllowed = false;
		await assert.rejects(async () => resetShiftPinPut(event('PUT', resetBody)), { status: 429 });
		assert.equal(calls.length, countBeforeReset);
		resetBudgetAllowed = true;
		assert.deepEqual(await (await resetShiftPinPut(event('PUT', resetBody))).json(), { ok: true });
		assert.deepEqual(calls.at(-1), {
			path: '/owner/shift-pin-reset',
			body: { branch: 'berau', actorId: session.userId, newPin: '6825' }
		});
		unavailable = true;
		await assert.rejects(async () => resetShiftPinPut(event('PUT', resetBody)), { status: 503 });
		await assert.rejects(async () => getSession(event('GET')), { status: 503 });
		await assert.rejects(
			async () => openSessionPost(event('POST', { id: 'new-shift', openingCash: 12000 })),
			{ status: 503 }
		);
		assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM sesi_toko').first('n'), 0);
	} finally {
		await close();
	}
}

export async function checkVerifiedPinForwarding() {
	const { changeCashierShift } = await import('../../lib/server/kiosk/cashierShift');
	const forwarded: Array<Record<string, unknown>> = [];
	const platform = {
		env: {
			REALTIME_HUB: {
				idFromName: (name: string) => name,
				get: () => ({
					fetch: async (request: Request) => {
						forwarded.push((await request.json()) as Record<string, unknown>);
						return Response.json({ ok: true, status: 'opened' });
					}
				})
			}
		}
	} as unknown as App.Platform;
	const cookies = {
		get: (name: string) =>
			name === 'zatiaras_kiosk_samarinda' ? '11111111-1111-4111-8111-111111111111' : undefined
	};
	const scope = { branch: 'samarinda' as const, sid: 'sid-1', pairedWebSession: true };
	const future = Date.now() + 300_000;
	const validWebSession = {
		id: 'sess-1',
		userId: 'kasir-1',
		username: 'kasir',
		role: 'kasir' as const,
		branch: 'samarinda' as const,
		createdAt: Date.now(),
		expiresAt: future + 600_000,
		unlockedPages: ['beranda'],
		unlockExpiresAt: future
	};
	const payload = {
		action: 'open',
		id: 'shift-open-1',
		openingCash: 50_000,
		expectedBranch: 'samarinda',
		expectedUserId: 'kasir-1'
	};
	await changeCashierShift(platform, cookies, scope, payload, validWebSession);
	assert.equal(forwarded.at(-1)?.pinVerifiedByWebSession, true);

	// Tidak meneruskan bypass saat unlock kedaluwarsa, beda kasir, beda cabang, atau pin dikirim.
	await changeCashierShift(platform, cookies, scope, payload, {
		...validWebSession,
		unlockExpiresAt: Date.now() - 1000
	});
	assert.equal(forwarded.at(-1)?.pinVerifiedByWebSession, undefined);

	await changeCashierShift(platform, cookies, scope, payload, {
		...validWebSession,
		userId: 'kasir-lain'
	});
	assert.equal(forwarded.at(-1)?.pinVerifiedByWebSession, undefined);

	await changeCashierShift(platform, cookies, scope, payload, {
		...validWebSession,
		branch: 'balikpapan' as const
	});
	assert.equal(forwarded.at(-1)?.pinVerifiedByWebSession, undefined);

	await changeCashierShift(platform, cookies, scope, { ...payload, pin: '9876' }, validWebSession);
	assert.equal(forwarded.at(-1)?.pinVerifiedByWebSession, undefined);
}
