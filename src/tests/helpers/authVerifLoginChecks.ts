import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createTestD1 } from './testD1';
import { seedProfil } from './authKioskRouteChecks';

export async function verifyQuotaLogoutRevocation(): Promise<void> {
	const hook = registerHooks({
		resolve(specifier, context, next) {
			return specifier === '$app/environment'
				? { url: 'data:text/javascript,export const dev=true;', shortCircuit: true }
				: next(specifier, context);
		}
	});
	const { POST } = await import('../../routes/api/logout/+server').finally(() => hook.deregister());
	const { getCashierScope } = await import('../../lib/server/kiosk/kioskSession');
	const main = 'samarinda.' + crypto.randomUUID();
	const old = crypto.randomUUID();
	const jar = new Map([
		['zatiaras_sid', main],
		['zatiaras_kiosk_samarinda', crypto.randomUUID()],
		['zatiaras_pos_sid', 'operasional:samarinda:' + old]
	]);
	const cookies = {
		get: (key: string) => jar.get(key),
		delete: (key: string) => jar.delete(key),
		set: (key: string, value: string) => jar.set(key, value)
	};
	assert.equal(getCashierScope(cookies, true)?.sid, old);
	assert.equal(getCashierScope(cookies)?.sid, 'web:' + main);
	const revoked: string[] = [];
	const platform = {
		env: {
			DB_SAMARINDA_GROUP: {
				prepare() {
					throw new Error('D1_ERROR: daily write limit exceeded');
				}
			},
			REALTIME_HUB: {
				idFromName: (name: string) => name,
				get: () => ({
					fetch: async (req: Request) => {
						assert.equal(new URL(req.url).pathname, '/device/logout');
						revoked.push((await req.json()).sid);
						return Response.json({ ok: true });
					}
				})
			}
		}
	};
	const response = await POST({ cookies, platform } as never);
	assert.equal(response.status, 503);
	assert.deepEqual(await response.json(), { success: false, code: 'SERVICE_UNAVAILABLE' });
	assert.deepEqual(revoked, ['web:' + main, old]);
	assert.equal(getCashierScope(cookies, true), null);
	assert.equal(jar.has('zatiaras_sid'), false);
	assert.equal(jar.has('zatiaras_pos_sid'), false);
}

export async function verifyVerifLoginHttpContract(): Promise<void> {
	const envHook = registerHooks({
		resolve(specifier, context, next) {
			if (specifier === '$app/environment') {
				return { url: 'data:text/javascript,export const dev=true;', shortCircuit: true };
			}
			return next(specifier, context);
		}
	});
	try {
		const { POST: VERIFLOGIN_POST } = await import('../../routes/api/veriflogin/+server');
		const cookieJar = {
			get: () => undefined,
			set: () => {},
			delete: () => {}
		};

		const validationRes = await VERIFLOGIN_POST({
			request: new Request('https://test.invalid/api/veriflogin', {
				method: 'POST',
				body: JSON.stringify({ username: '', password: '', branch: 'samarinda' })
			}),
			getClientAddress: () => '10.9.0.10',
			cookies: cookieJar,
			platform: { env: {} }
		} as never);
		assert.equal(validationRes.status, 400);
		assert.match(validationRes.headers.get('Content-Type') ?? '', /^application\/json\b/i);
		assert.deepEqual(await validationRes.json(), {
			success: false,
			code: 'VALIDATION_ERROR',
			message: 'Username dan password wajib diisi'
		});

		const { db, close } = await createTestD1();
		try {
			await seedProfil(db, 'owner-http', 'Rahasia42', 'pemilik');
			const okRes = await VERIFLOGIN_POST({
				request: new Request('https://test.invalid/api/veriflogin', {
					method: 'POST',
					body: JSON.stringify({
						username: 'owner-http',
						password: 'Rahasia42',
						branch: 'samarinda'
					})
				}),
				getClientAddress: () => '10.9.0.11',
				cookies: cookieJar,
				platform: { env: { DB_SAMARINDA_GROUP: db } }
			} as never);
			assert.equal(okRes.status, 200);
			assert.match(okRes.headers.get('Content-Type') ?? '', /^application\/json\b/i);
			const okBody = (await okRes.json()) as { success: boolean; user?: { username: string } };
			assert.equal(okBody.success, true);
			assert.equal(okBody.user?.username, 'owner-http');

			const quotaDb = {
				prepare(sql: string) {
					if (/\bfrom\s+[`"]?profil\b/i.test(sql)) {
						throw new Error('D1_ERROR: daily read limit exceeded');
					}
					return db.prepare(sql);
				},
				batch: db.batch.bind(db)
			};
			const quotaRes = await VERIFLOGIN_POST({
				request: new Request('https://test.invalid/api/veriflogin', {
					method: 'POST',
					body: JSON.stringify({ username: 'kasir', password: 'fixture', branch: 'samarinda' })
				}),
				getClientAddress: () => '10.9.0.12',
				cookies: cookieJar,
				platform: { env: { DB_SAMARINDA_GROUP: quotaDb } }
			} as never);
			assert.equal(quotaRes.status, 503);
			assert.match(quotaRes.headers.get('Content-Type') ?? '', /^application\/json\b/i);
			assert.equal(quotaRes.headers.get('x-kiosk-login'), 'd1-daily-limit');
			assert.equal(quotaRes.headers.get('Cache-Control'), 'no-store');
			assert.deepEqual(await quotaRes.json(), {
				success: false,
				code: 'SERVICE_UNAVAILABLE',
				message: 'Kuota harian database habis. Login pusat sementara tidak tersedia.'
			});

			// 429 RATE_LIMITED wajib menyertakan header Retry-After sesuai retryAfterSeconds di body.
			const futureReset = Date.now() + 42_000;
			await db
				.prepare(
					`INSERT INTO rate_limits (id, cabang_id, identifier, count, reset_at, updated_at)
					 VALUES (?, 'samarinda', ?, 15, ?, ?)`
				)
				.bind(
					'samarinda:login:user:owner-rate-limited',
					'login:user:owner-rate-limited',
					futureReset,
					Date.now()
				)
				.run();
			const rateRes = await VERIFLOGIN_POST({
				request: new Request('https://test.invalid/api/veriflogin', {
					method: 'POST',
					body: JSON.stringify({
						username: 'owner-rate-limited',
						password: 'any',
						branch: 'samarinda'
					})
				}),
				getClientAddress: () => '10.9.0.13',
				cookies: cookieJar,
				platform: { env: { DB_SAMARINDA_GROUP: db } }
			} as never);
			assert.equal(rateRes.status, 429);
			assert.match(rateRes.headers.get('Content-Type') ?? '', /^application\/json\b/i);
			const rateBody = (await rateRes.json()) as {
				success: boolean;
				code: string;
				retryAfterSeconds: number;
			};
			assert.equal(rateBody.success, false);
			assert.equal(rateBody.code, 'RATE_LIMITED');
			assert.ok(rateBody.retryAfterSeconds > 0);
			assert.equal(rateRes.headers.get('Retry-After'), String(rateBody.retryAfterSeconds));

			// D1 daily limit + cookie kios ada + REALTIME_HUB tidak ada -> tetap fallback 503 JSON, bukan 500.
			const kioskToken = crypto.randomUUID();
			const kioskCookieJar = {
				get: (name: string) => (name === 'zatiaras_kiosk_samarinda' ? kioskToken : undefined),
				set: () => {},
				delete: () => {}
			};
			const noHubRes = await VERIFLOGIN_POST({
				request: new Request('https://test.invalid/api/veriflogin', {
					method: 'POST',
					body: JSON.stringify({ username: 'kasir', password: 'fixture', branch: 'samarinda' })
				}),
				getClientAddress: () => '10.9.0.14',
				cookies: kioskCookieJar,
				platform: { env: { DB_SAMARINDA_GROUP: quotaDb } }
			} as never);
			assert.equal(noHubRes.status, 503);
			assert.match(noHubRes.headers.get('Content-Type') ?? '', /^application\/json\b/i);
			assert.equal(noHubRes.headers.get('x-kiosk-login'), 'd1-daily-limit');
			assert.deepEqual(await noHubRes.json(), {
				success: false,
				code: 'SERVICE_UNAVAILABLE',
				message: 'Kuota harian database habis. Login pusat sementara tidak tersedia.'
			});

			// D1 daily limit + cookie kios ada + REALTIME_HUB sehat -> tetap login kios 200.
			const kioskSid = crypto.randomUUID();
			const hubCookiesSet: unknown[][] = [];
			const healthyHubRes = await VERIFLOGIN_POST({
				request: new Request('https://test.invalid/api/veriflogin', {
					method: 'POST',
					body: JSON.stringify({ username: 'kasir', password: 'fixture', branch: 'samarinda' })
				}),
				getClientAddress: () => '10.9.0.15',
				cookies: {
					get: kioskCookieJar.get,
					set: (...args: unknown[]) => hubCookiesSet.push(args),
					delete: () => {}
				},
				platform: {
					env: {
						DB_SAMARINDA_GROUP: quotaDb,
						REALTIME_HUB: {
							idFromName: (name: string) => name,
							get: () => ({
								fetch: async () =>
									Response.json({ ok: true, sid: kioskSid, expiresAt: Date.now() + 60_000 })
							})
						}
					}
				}
			} as never);
			assert.equal(healthyHubRes.status, 200);
			assert.deepEqual(await healthyHubRes.json(), { success: true, scope: 'operasional' });
			assert.ok(
				hubCookiesSet.some(
					(c) => c[0] === 'zatiaras_sid' && c[1] === `operasional:samarinda:${kioskSid}`
				)
			);
			assert.ok(hubCookiesSet.every((c) => c[0] !== 'zatiaras_pos_sid'));
		} finally {
			await close();
		}
	} finally {
		envHook.deregister();
	}
}
