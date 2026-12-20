import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import bcrypt from 'bcryptjs';
import { requireSessionBranch } from '../lib/server/apiAuth';
import { attemptLogin } from '../lib/server/services/authService';
import { createTestD1 } from './helpers/testD1';
import test from 'node:test';

// auth boundary: kontrak negatif login seragam + sukses sesi,
// lewat service yang dipakai route tipis.
async function seedProfil(
	db: { prepare: (sql: string) => { bind: (...a: unknown[]) => { run: () => Promise<unknown> } } },
	username: string,
	passwordPlain: string,
	role: string
) {
	await db
		.prepare(
			`INSERT INTO profil (id, cabang_id, username, password, role, updated_at)
			 VALUES (?, 'samarinda', ?, ?, ?, ?)`
		)
		.bind(
			`user-${username}`,
			username,
			await bcrypt.hash(passwordPlain, 4),
			role,
			new Date().toISOString()
		)
		.run();
}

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
	const { POST } = await import('../routes/api/perangkat-kasir/+server');
	const { isCsrfProtectedRequest } = await import('../lib/server/csrfPolicy');
	assert.equal(isCsrfProtectedRequest('/api/perangkat-kasir', 'POST'), true);
	const { db, close } = await createTestD1();
	try {
		await seedProfil(db, 'kasir', crypto.randomUUID(), 'kasir');
		const token = crypto.randomUUID();
		const written: unknown[][] = [];
		let enrolled = 0;
		const submit = (role: string, branch: string, self = false, userId = 'user-kasir') =>
			POST({
				request: new Request('https://test.invalid/api/perangkat-kasir', {
					method: 'POST',
					body: JSON.stringify({ username: self ? 'akun-lain' : 'kasir', branch, self })
				}),
				locals: { authSession: { role, branch: 'samarinda', userId } },
				cookies: { set: (...items: unknown[]) => written.push(items) },
				platform: {
					env: {
						DB_SAMARINDA_GROUP: db,
						REALTIME_HUB: {
							idFromName: (name: string) => name,
							get: (name: string) => ({
								fetch: async (req: Request) => {
									assert.equal(name, 'cashier:samarinda');
									const data = await req.json();
									assert.equal(data.role, 'kasir');
									assert.equal(data.userId, 'user-kasir');
									assert.match(data.verifier, /^\$2/);
									enrolled++;
									return Response.json({ ok: true, token }, { status: 201 });
								}
							})
						}
					}
				}
			} as never);
		await assert.rejects(async () => submit('kasir', 'samarinda'), { status: 403 });
		await assert.rejects(async () => submit('pemilik', 'berau'), { status: 403 });
		await assert.rejects(async () => submit('kasir', 'berau', true), { status: 403 });
		await assert.rejects(async () => submit('karyawan', 'samarinda', true), { status: 403 });
		await assert.rejects(async () => submit('kasir', 'samarinda', true, 'akun-hilang'), {
			status: 400
		});
		assert.equal(enrolled, 0);
		for (const res of [
			await submit('kasir', 'samarinda', true),
			await submit('pemilik', 'samarinda')
		]) {
			assert.equal(res.status, 201);
			assert.deepEqual(await res.json(), { success: true });
		}
		assert.equal(enrolled, 2);
		assert.equal(written[0][1], token);
		assert.equal((written[0][2] as { httpOnly: boolean }).httpOnly, true);
	} finally {
		await close();
	}
});

test('aktivasi koordinator cabang menolak selain pemilik dan memerlukan konfirmasi', async () => {
	const { PATCH } = await import('../routes/api/perangkat-kasir/+server');
	const { isCsrfProtectedRequest } = await import('../lib/server/csrfPolicy');
	assert.equal(isCsrfProtectedRequest('/api/perangkat-kasir', 'PATCH'), true);
	const activate = (
		role: string,
		branch: string,
		confirm?: string,
		fetch?: (request: Request) => Promise<Response>
	) =>
		PATCH({
			locals: { authSession: { role, branch } },
			platform: {
				env: {
					REALTIME_HUB: fetch
						? {
								idFromName: (name: string) => name,
								get: (name: string) => {
									assert.equal(name, `cashier:${branch}`);
									return { fetch };
								}
							}
						: undefined
				}
			},
			request: new Request('https://test.invalid/api/perangkat-kasir', {
				method: 'PATCH',
				body: JSON.stringify({ confirm })
			})
		} as never);
	const okFetch = async () => Response.json({ ok: true, status: 'initialized' });
	await assert.rejects(
		async () => activate('kasir', 'balikpapan', 'balikpapan-production', okFetch),
		{ status: 403 }
	);
	await assert.rejects(async () => activate('pemilik', 'berau', 'balikpapan-production', okFetch), {
		status: 404
	});
	await assert.rejects(
		async () => activate('pemilik', 'balikpapan', 'balikpapan-production', undefined),
		{ status: 404 }
	);
	await assert.rejects(async () => activate('pemilik', 'balikpapan', undefined, okFetch), {
		status: 400
	});
	await assert.rejects(
		async () => activate('pemilik', 'balikpapan', 'balikpapan-staging', okFetch),
		{ status: 400 }
	);
	const confirmation = 'rollback-balikpapan-production';
	await assert.rejects(async () => activate('kasir', 'balikpapan', confirmation, okFetch), {
		status: 403
	});
	await assert.rejects(async () => activate('pemilik', 'berau', confirmation, okFetch), {
		status: 404
	});
	await assert.rejects(
		async () =>
			activate('pemilik', 'balikpapan', confirmation, async () => Response.json({ ok: true })),
		{ status: 409 }
	);
	const result = await activate('pemilik', 'balikpapan', confirmation, async (request) => {
		assert.equal(request.url, 'https://cashier.internal/projection/rollback-production');
		assert.deepEqual(await request.json(), { branch: 'balikpapan' });
		return Response.json({ ok: true, status: 'rolled-back' });
	});
	assert.deepEqual(await result.json(), { success: true });
	for (const branch of ['samarinda', 'balikpapan', 'berau']) {
		const production = await PATCH({
			locals: { authSession: { role: 'pemilik', branch } },
			platform: {
				env: {
					REALTIME_HUB: {
						idFromName: (name: string) => name,
						get: (name: string) => ({
							fetch: async (request: Request) => {
								assert.equal(name, `cashier:${branch}`);
								assert.deepEqual(await request.json(), { branch });
								assert.equal(
									request.url,
									'https://cashier.internal/projection/activate-production'
								);
								return Response.json({ ok: true, status: 'initialized' });
							}
						})
					}
				}
			},
			request: new Request('https://test.invalid/api/perangkat-kasir', {
				method: 'PATCH',
				body: JSON.stringify({ confirm: `${branch}-production` })
			})
		} as never);
		assert.deepEqual(await production.json(), { success: true });
	}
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
	const { PUT } = await import('../routes/api/perangkat-kasir/+server');
	const { isCsrfProtectedRequest } = await import('../lib/server/csrfPolicy');
	const { verifyPosPricingToken } = await import('../lib/server/posPricingToken');
	const { buildKioskCatalog } = await import('../lib/server/kiosk/prepareKioskCatalog');
	const { publicKioskProduct, readKioskCatalog } = await import('../lib/server/kiosk/kioskCatalog');
	const { branchContext } = await import('../lib/server/branchResolver');
	assert.equal(isCsrfProtectedRequest('/api/perangkat-kasir', 'PUT'), true);
	const { db, close } = await createTestD1();
	try {
		const catId = crypto.randomUUID();
		const id = crypto.randomUUID();
		await db
			.prepare(
				`INSERT INTO kategori(id,cabang_id,nama,is_active) VALUES (?,'samarinda','Aneka Jus',1)`
			)
			.bind(catId)
			.run();
		await db
			.prepare(
				`INSERT INTO produk(id,cabang_id,nama,harga,stok,kategori_id,tipe,gambar,deskripsi,is_active) VALUES (?,'samarinda','Jus Uji',10000,5,?,'minuman','produk/samarinda/jus.webp','Segar',1)`
			)
			.bind(id, catId)
			.run();
		const env = {
			DB_SAMARINDA_GROUP: db,
			POS_PRICE_SIGNING_KEY: crypto.randomUUID(),
			REALTIME_HUB: {
				idFromName: (name: string) => name,
				get: (name: unknown) => ({
					fetch: async (req: Request) => {
						assert.equal(name, 'cashier:samarinda');
						assert.equal(req.url, 'https://cashier.internal/device/refresh-pilot-catalog');
						const { branch } = await req.json();
						assert.equal(branch, 'samarinda');
						const catalog = await buildKioskCatalog({ env }, branchContext('samarinda'));
						assert.equal(catalog.branch, branch);
						assert.equal(catalog.categories.length, 1);
						assert.equal(catalog.categories[0].nama, 'Aneka Jus');
						const product = catalog.products.find((item: { id: string }) => item.id === id);
						assert.ok(product);
						assert.equal(product.kategori_id, catId);
						assert.equal(product.gambar, 'produk/samarinda/jus.webp');
						assert.equal(product.deskripsi, 'Segar');
						assert.equal(product.tipe, 'minuman');
						const parsed = readKioskCatalog(catalog, 'samarinda', Date.now());
						assert.ok(parsed?.length);
						const pub = publicKioskProduct(parsed[0]);
						assert.deepEqual(pub.category, { id: catId, nama: 'Aneka Jus' });
						assert.equal(pub.gambar, 'produk/samarinda/jus.webp');
						assert.equal(pub.deskripsi, 'Segar');
						assert.equal(pub.tipe, 'minuman');
						const token = await verifyPosPricingToken<{ id: string; harga: number }>(
							env,
							product.price_token,
							{ kind: 'catalog_product', branch }
						);
						assert.equal(token.data.id, id);
						assert.equal(token.data.harga, 10000);
						return Response.json({ ok: true, status: 'updated' });
					}
				})
			}
		};
		const prepare = (role: string) =>
			PUT({ locals: { authSession: { role, branch: 'samarinda' } }, platform: { env } } as never);
		await assert.rejects(async () => prepare('kasir'), { status: 403 });
		assert.deepEqual(await (await prepare('pemilik')).json(), { success: true });
	} finally {
		await close();
	}
});

test('penjualan koordinator menerima item kustom valid dan menolak payload campuran', async () => {
	const { parseKioskSale } = await import('../lib/utils/kioskSaleInput');
	const { kioskPaymentLines } = await import('../lib/utils/kioskPaymentLines');
	const { kioskItemNames, kioskLocalCards } = await import('../lib/utils/productionOrders');
	const { resolveCoordinatedDeviceLines } = await import('../lib/server/checkout/coordinatedSale');
	const lines = kioskPaymentLines(
		[
			{
				product: { id: 'custom-1', nama: 'Jus Mangga Spesial', harga: 18000, tipe: 'custom' },
				addOns: [],
				gula: '',
				es: '',
				jumlah: 2,
				catatan: 'Tanpa gula'
			}
		],
		[]
	);
	assert.deepEqual(lines, [
		{
			customName: 'Jus Mangga Spesial',
			qty: 2,
			unitPrice: 18000,
			portion: 'reguler',
			addOnIds: [],
			gula: undefined,
			es: undefined,
			catatan: 'Tanpa gula'
		}
	]);
	const sale = parseKioskSale({
		id: 'sale-custom-01',
		shiftId: 'shift-1',
		payment: 'tunai',
		cash: 40000,
		customerName: 'Budi',
		lines
	});
	const resolved = resolveCoordinatedDeviceLines(sale.lines, []);
	assert.equal(resolved.total, 36000);
	assert.equal(resolved.items[0].product_id, null);
	assert.equal(resolved.items[0].nama_kustom, 'Jus Mangga Spesial');
	assert.equal(resolved.items[0].custom_price, 18000);
	const intent = {
		...sale,
		customerName: 'Budi',
		qrisConfirmed: false
	};
	assert.deepEqual(kioskItemNames(intent, []), [{ name: 'Jus Mangga Spesial', extras: [] }]);
	const cards = kioskLocalCards([
		{ sale: intent, queuedAt: Date.now(), attempts: 0, retryAt: 0, review: null }
	]);
	assert.equal(cards.length, 1);
	assert.equal(cards[0].items[0].nama, 'Jus Mangga Spesial');
	assert.throws(() =>
		parseKioskSale({
			...sale,
			lines: [
				{
					productId: 'prod-1',
					customName: 'Bypass',
					qty: 1,
					unitPrice: 1000,
					portion: 'reguler',
					addOnIds: []
				}
			]
		})
	);
	assert.throws(() =>
		parseKioskSale({
			...sale,
			lines: [
				{
					customName: 'Bad Jumbo',
					qty: 1,
					unitPrice: 10000,
					portion: 'jumbo',
					addOnIds: []
				}
			]
		})
	);
	assert.throws(() =>
		resolveCoordinatedDeviceLines(
			[
				{
					productId: 'prod-1',
					customName: 'Bypass',
					qty: 1,
					unitPrice: 1000,
					portion: 'reguler',
					addOnIds: []
				}
			],
			[]
		)
	);
});

test('sesi kios meneruskan offlineCashGrant 24 jam valid dan menolak grant tidak cocok', async () => {
	const { readKioskSession } = await import('../lib/server/kiosk/kioskSession');
	const now = Date.now();
	const hour = 60 * 60 * 1000;
	const catalogExpiresAt = now + 48 * hour;
	const token = crypto.randomUUID();
	const sid = crypto.randomUUID();
	const cookies = {
		get: (key: string) => (key === 'zatiaras_kiosk_samarinda' ? token : undefined)
	};
	const readWith = (offlineCashGrant: unknown) =>
		readKioskSession(
			{
				env: {
					REALTIME_HUB: {
						idFromName: (name: string) => name,
						get: () => ({
							fetch: async () =>
								Response.json({
									ok: true,
									scope: 'operasional',
									username: 'kasir',
									userId: 'user-1',
									expiresAt: now + 6 * hour,
									shiftStatus: {
										state: 'open',
										id: 'shift-1',
										openingCash: 100000,
										salesSummary: {
											cashSales: 0,
											nonCashSales: 0,
											expectedCash: 100000,
											saleCount: 0
										}
									},
									catalogExpiresAt,
									products: [],
									pinRequired: false,
									...(offlineCashGrant !== undefined ? { offlineCashGrant } : {})
								})
						})
					}
				}
			} as never,
			cookies,
			{ branch: 'samarinda', sid }
		);
	const valid = await readWith({
		branch: 'samarinda',
		userId: 'user-1',
		shiftId: 'shift-1',
		issuedAt: now,
		expiresAt: now + 24 * hour,
		catalogExpiresAt
	});
	assert.deepEqual(valid?.offlineCashGrant, {
		branch: 'samarinda',
		userId: 'user-1',
		shiftId: 'shift-1',
		issuedAt: now,
		expiresAt: now + 24 * hour,
		catalogExpiresAt
	});
	const denied = await readWith(null);
	assert.equal(denied?.offlineCashGrant, null);
	const tooLong = await readWith({
		branch: 'samarinda',
		userId: 'user-1',
		shiftId: 'shift-1',
		issuedAt: now,
		expiresAt: now + 25 * hour,
		catalogExpiresAt
	});
	assert.equal(tooLong?.offlineCashGrant, null);
	const wrongBranch = await readWith({
		branch: 'berau',
		userId: 'user-1',
		shiftId: 'shift-1',
		issuedAt: now,
		expiresAt: now + 24 * hour,
		catalogExpiresAt
	});
	assert.equal(wrongBranch?.offlineCashGrant, null);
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
	const hook = registerHooks({
		resolve(specifier, context, next) {
			return specifier === '$app/environment'
				? { url: 'data:text/javascript,export const dev=true;', shortCircuit: true }
				: next(specifier, context);
		}
	});
	const { POST } = await import('../routes/api/logout/+server').finally(() => hook.deregister());
	const { getCashierScope } = await import('../lib/server/kiosk/kioskSession');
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
	const envHook = registerHooks({
		resolve(specifier, context, next) {
			if (specifier === '$app/environment') {
				return { url: 'data:text/javascript,export const dev=true;', shortCircuit: true };
			}
			return next(specifier, context);
		}
	});
	try {
		const { POST: VERIFLOGIN_POST } = await import('../routes/api/veriflogin/+server');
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
});
