import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { createTestD1 } from './testD1';

export async function seedProfil(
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

export async function verifyCashierDeviceEnrollment(): Promise<void> {
	const { POST } = await import('../../routes/api/perangkat-kasir/+server');
	const { isCsrfProtectedRequest } = await import('../../lib/server/csrfPolicy');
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
}

export async function verifyCoordinatorActivation(): Promise<void> {
	const { PATCH } = await import('../../routes/api/perangkat-kasir/+server');
	const { isCsrfProtectedRequest } = await import('../../lib/server/csrfPolicy');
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
}

export async function verifyKioskCatalogPreparation(): Promise<void> {
	const { PUT } = await import('../../routes/api/perangkat-kasir/+server');
	const { isCsrfProtectedRequest } = await import('../../lib/server/csrfPolicy');
	const { verifyPosPricingToken } = await import('../../lib/server/posPricingToken');
	const { buildKioskCatalog } = await import('../../lib/server/kiosk/prepareKioskCatalog');
	const { publicKioskProduct, readKioskCatalog } =
		await import('../../lib/server/kiosk/kioskCatalog');
	const { branchContext } = await import('../../lib/server/branchResolver');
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
}

export async function verifyCoordinatedCustomSaleLines(): Promise<void> {
	const { parseKioskSale } = await import('../../lib/utils/kioskSaleInput');
	const { kioskPaymentLines } = await import('../../lib/utils/kioskPaymentLines');
	const { kioskItemNames, kioskLocalCards } = await import('../../lib/utils/productionOrders');
	const { resolveCoordinatedDeviceLines } =
		await import('../../lib/server/checkout/coordinatedSale');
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
}

export async function verifyKioskOfflineCashGrant(): Promise<void> {
	const { readKioskSession } = await import('../../lib/server/kiosk/kioskSession');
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
}
