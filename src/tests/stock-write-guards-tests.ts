import assert from 'node:assert/strict';
import { branchContext } from '../lib/server/branchResolver';
import { writeStockPolicy } from '../lib/server/stock/stockPolicy';
import { POST as BahanMutasiPost } from '../routes/api/bahan-mutasi/+server';
import { PATCH as BahanPatch, POST as BahanPost } from '../routes/api/bahan/+server';
import { POST as ProductSave } from '../routes/api/produk/save-atomic/+server';
import { PATCH as ProductPatch, POST as ProductPost } from '../routes/api/produk/+server';
import { createTestD1 } from './helpers/testD1';

const { db, close } = await createTestD1();
const samarinda = branchContext('samarinda');
const owner = { userId: 'owner-1', role: 'pemilik' };

function session() {
	return {
		id: 'session-owner',
		userId: 'owner-1',
		username: 'owner',
		role: 'pemilik',
		branch: 'samarinda',
		createdAt: 0,
		expiresAt: Date.now() + 60_000,
		unlockedPages: [],
		unlockExpiresAt: 0
	};
}

function event(body: unknown, method: 'POST' | 'PATCH' = 'POST') {
	return {
		request: new Request('https://test.invalid/api/x', {
			method,
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		}),
		url: new URL('https://test.invalid/api/x'),
		locals: { authSession: session() },
		platform: { env: { DB_SAMARINDA_GROUP: db } }
	};
}

async function expectStatus(run: () => unknown, status: number): Promise<void> {
	await assert.rejects(
		async () => run(),
		(error: { status?: number }) => error.status === status
	);
}

try {
	await db.batch([
		db.prepare(
			`INSERT INTO produk (id, cabang_id, nama, harga, stok, lacak_stok, lacak_bahan, is_active)
			 VALUES ('guard-product', 'samarinda', 'Guard', 10000, 3, 1, 0, 1)`
		),
		db.prepare(
			`INSERT INTO bahan (id, cabang_id, nama, satuan, stok_saat_ini, is_active)
			 VALUES ('guard-bahan', 'samarinda', 'Guard Bahan', 'gram', 10, 1)`
		)
	]);

	await db
		.prepare(
			`WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n<100)
		INSERT INTO bahan(id,cabang_id,nama,satuan,stok_saat_ini,is_active)
		SELECT 'berat-'||n, 'samarinda', 'Bahan '||n,'gram',10,1 FROM nums`
		)
		.run();
	const recipeSave = async (
		count: number,
		id?: string,
		version?: string,
		repeat = false,
		beforeBatch?: () => Promise<unknown>
	) => {
		const request = event({
			produk: { id, nama: 'Campuran', harga: 12500, lacak_bahan: true },
			expected_recipe_version: version,
			resep: Array.from({ length: count }, (_, i) => ({
				bahan_id: 'berat-' + (1 + (repeat ? i % 50 : i)),
				porsi: i < 50 ? 'reguler' : 'jumbo',
				jumlah_per_item: 1
			}))
		});
		if (beforeBatch) {
			request.platform.env.DB_SAMARINDA_GROUP = new Proxy(db, {
				get(target, key) {
					if (key === 'batch')
						return async (statements: Parameters<typeof db.batch>[0]) => {
							await beforeBatch();
							return target.batch(statements);
						};
					const value = Reflect.get(target, key);
					return typeof value === 'function' ? value.bind(target) : value;
				}
			});
		}
		const response = (await ProductSave(request as never)) as Response;
		return (await response.json()) as {
			pending_sync: boolean;
			sequence: number;
			recipe_version: string;
			data: { product: { id: string } };
		};
	};
	const created = await recipeSave(99, undefined, undefined, true);
	const recipeId = created.data.product.id;
	assert.equal(created.pending_sync, false);
	assert.equal(created.sequence, 0);
	await expectStatus(() => recipeSave(100, recipeId), 409);
	const original = created.recipe_version;
	assert.equal(original.split(',').length, 99);
	const insertLegacy = () =>
		db
			.prepare(
				`INSERT INTO resep_produk (id,cabang_id,produk_id,bahan_id,porsi,jumlah_per_item)
		 VALUES ('z-legacy','samarinda',?,'guard-bahan','reguler',1)`
			)
			.bind(recipeId)
			.run();
	const deleteLegacy = () => db.prepare("DELETE FROM resep_produk WHERE id='z-legacy'").run();
	await expectStatus(() => recipeSave(100, recipeId, original, false, insertLegacy), 409);
	await expectStatus(() => recipeSave(100, recipeId, original), 409);
	await expectStatus(
		() => recipeSave(100, recipeId, original + ',z-legacy', false, deleteLegacy),
		409
	);
	await expectStatus(() => recipeSave(100, recipeId, original + ',z-legacy'), 409);
	const current = await recipeSave(100, recipeId, created.recipe_version);
	assert.notEqual(current.recipe_version, created.recipe_version);
	await expectStatus(() => recipeSave(101, recipeId, current.recipe_version), 400);
	await expectStatus(() => recipeSave(99, recipeId, created.recipe_version), 409);
	const results = await Promise.allSettled([
		recipeSave(100, recipeId, current.recipe_version, true),
		recipeSave(99, recipeId, current.recipe_version, true)
	]);
	assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
	assert.equal(results.find((r) => r.status === 'rejected')?.reason.status, 409);

	// Tracked: manual mutation allowed.
	// Klien tidak boleh menyamar sebagai mutasi penjualan: 'pos'/'void' menentukan stok kembali saat void.
	await BahanMutasiPost(
		event({
			payload: { bahan_id: 'guard-bahan', delta_jumlah: 1, sumber: 'pos', source: 'pos' }
		}) as unknown as Parameters<typeof BahanMutasiPost>[0]
	);
	assert.deepEqual(
		(
			await db
				.prepare(`SELECT DISTINCT sumber FROM bahan_mutasi WHERE bahan_id = 'guard-bahan'`)
				.all<{ sumber: string }>()
		).results.map((row) => row.sumber),
		['manual']
	);
	await expectStatus(
		() =>
			ProductPatch(
				event({ payload: { stok: 20 }, where: { id: 'guard-product' } }, 'PATCH') as never
			),
		409
	);

	// Form basi tak menimpa saldo. Buka (stok 3) -> checkout susutkan
	// jadi 1 -> simpan metadata dengan stok tangkapan 3: saldo tetap 1.
	await db.prepare(`UPDATE produk SET stok = 1, is_active = 0 WHERE id = 'guard-product'`).run();
	const staleSave = (await ProductSave(
		event({
			produk: { id: 'guard-product', nama: 'Guard Stale', harga: 11000, stok: 3, lacak_stok: true }
		}) as unknown as Parameters<typeof ProductSave>[0]
	)) as Response;
	assert.equal(staleSave.status, 200);
	assert.equal(
		await db.prepare("SELECT stok FROM produk WHERE id = 'guard-product'").first<number>('stok'),
		1
	);
	assert.equal(
		await db.prepare("SELECT nama FROM produk WHERE id = 'guard-product'").first<string>('nama'),
		'Guard Stale'
	);
	assert.equal(
		await db
			.prepare("SELECT is_active FROM produk WHERE id = 'guard-product'")
			.first<number>('is_active'),
		0,
		'edit tanpa status tidak membuat menu habis tersedia lagi'
	);
	await db
		.prepare(`UPDATE produk SET stok = 3, nama = 'Guard', is_active = 1 WHERE id = 'guard-product'`)
		.run();

	// PATCH metadata bahan menolak field saldo; mutasi bersamaan utuh.
	await db.prepare(`UPDATE bahan SET stok_saat_ini = 7 WHERE id = 'guard-bahan'`).run();
	await expectStatus(
		() =>
			BahanPatch({
				...event({
					payload: { nama: 'Guard Bahan', stok_saat_ini: 10 },
					where: { id: 'guard-bahan' }
				}),
				request: new Request('https://test.invalid/api/x', {
					method: 'PATCH',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						payload: { nama: 'Guard Bahan', stok_saat_ini: 10 },
						where: { id: 'guard-bahan' }
					})
				})
			} as unknown as Parameters<typeof BahanPatch>[0]),
		400
	);
	assert.equal(
		await db
			.prepare("SELECT stok_saat_ini FROM bahan WHERE id = 'guard-bahan'")
			.first<number>('stok_saat_ini'),
		7
	);
	const bahanMetaOk = (await BahanPatch({
		...event({ payload: {}, where: { id: 'guard-bahan' } }),
		request: new Request('https://test.invalid/api/x', {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ payload: { nama: 'Guard Bahan Meta' }, where: { id: 'guard-bahan' } })
		})
	} as unknown as Parameters<typeof BahanPatch>[0])) as Response;
	assert.equal(bahanMetaOk.status, 200);
	assert.equal(
		await db
			.prepare("SELECT stok_saat_ini FROM bahan WHERE id = 'guard-bahan'")
			.first<number>('stok_saat_ini'),
		7
	);
	await expectStatus(
		() =>
			ProductPatch(
				event({ payload: { stok: 20 }, where: { id: 'guard-product' } }, 'PATCH') as never
			),
		409
	);

	await writeStockPolicy(db, samarinda, {
		expectedRevision: 0,
		mode: 'ignored',
		actor: owner,
		now: '2026-09-24T07:00:00.000Z'
	});

	// Ignored: mutation, bahan stock create/patch, product stock edit rejected.
	await expectStatus(
		() =>
			BahanMutasiPost(
				event({ payload: { bahan_id: 'guard-bahan', delta_jumlah: 1 } }) as unknown as Parameters<
					typeof BahanMutasiPost
				>[0]
			),
		409
	);
	await expectStatus(
		() =>
			BahanPost(
				event({
					payload: { nama: 'Baru', satuan: 'gram', stok_saat_ini: 5 }
				}) as unknown as Parameters<typeof BahanPost>[0]
			),
		409
	);
	await expectStatus(
		() =>
			BahanPatch({
				...event({ payload: { stok_saat_ini: 11 }, where: { id: 'guard-bahan' } }),
				request: new Request('https://test.invalid/api/x', {
					method: 'PATCH',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ payload: { stok_saat_ini: 11 }, where: { id: 'guard-bahan' } })
				})
			} as unknown as Parameters<typeof BahanPatch>[0]),
		409
	);
	// Ignored: edit metadata dengan stok basi diabaikan (200, saldo utuh);
	// hanya ubah flag lacak yang ditolak.
	const staleIgnored = (await ProductSave(
		event({
			produk: { id: 'guard-product', nama: 'Guard', harga: 10000, stok: 99, lacak_stok: true }
		}) as unknown as Parameters<typeof ProductSave>[0]
	)) as Response;
	assert.equal(staleIgnored.status, 200);
	await expectStatus(
		() =>
			ProductPost(
				event({ payload: { id: 'direct-ignored', nama: 'Direct', harga: 1000, stok: 5 } }) as never
			),
		409
	);
	await expectStatus(
		() =>
			ProductPost(
				event({
					payload: [
						{ id: 'direct-first', nama: 'First', harga: 1000 },
						{ id: 'direct-second', nama: 'Second', harga: 1000, lacak_stok: true }
					]
				}) as never
			),
		409
	);
	await expectStatus(
		() =>
			ProductPatch(
				event({ payload: { stok: 20 }, where: { id: 'guard-product' } }, 'PATCH') as never
			),
		409
	);
	await expectStatus(
		() =>
			ProductPatch(
				event({ payload: { lacak_stok: false }, where: { ids: 'guard-product' } }, 'PATCH') as never
			),
		409
	);
	assert.equal(
		await db.prepare("SELECT stok FROM produk WHERE id = 'guard-product'").first<number>('stok'),
		3
	);
	assert.equal(
		await db
			.prepare("SELECT lacak_stok FROM produk WHERE id = 'guard-product'")
			.first<number>('lacak_stok'),
		1
	);
	assert.equal(
		await db
			.prepare("SELECT COUNT(*) AS n FROM produk WHERE id LIKE 'direct-%'")
			.first<number>('n'),
		0
	);

	// Ignored: metadata-only product update and costing-only bahan update pass.
	const metadataOk = (await ProductSave(
		event({
			produk: { id: 'guard-product', nama: 'Guard Baru', harga: 12000, stok: 3, lacak_stok: true }
		}) as unknown as Parameters<typeof ProductSave>[0]
	)) as Response;
	assert.equal(metadataOk.status, 200);
	const costingOk = (await BahanPatch({
		...event({ payload: {}, where: { id: 'guard-bahan' } }),
		request: new Request('https://test.invalid/api/x', {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				payload: { nama: 'Guard Bahan Baru' },
				where: { id: 'guard-bahan' }
			})
		})
	} as unknown as Parameters<typeof BahanPatch>[0])) as Response;
	assert.equal(costingOk.status, 200);
	const genericMetadataOk = (await ProductPatch(
		event(
			{ payload: { nama: 'Guard via metadata' }, where: { id: 'guard-product' } },
			'PATCH'
		) as never
	)) as Response;
	assert.equal(genericMetadataOk.status, 200);
	const genericCreateOk = (await ProductPost(
		event({ payload: { id: 'metadata-only', nama: 'Tanpa stok', harga: 1000 } }) as never
	)) as Response;
	assert.equal(genericCreateOk.status, 200);
	assert.deepEqual(
		{
			...(await db
				.prepare("SELECT stok, lacak_stok FROM produk WHERE id = 'metadata-only'")
				.first())
		},
		{ stok: 0, lacak_stok: 0 }
	);
	assert.equal(
		await db.prepare("SELECT nama FROM produk WHERE id = 'guard-product'").first<string>('nama'),
		'Guard via metadata'
	);

	console.log('stock-write-guards-tests: ignored-mode mutation boundaries passed');
} finally {
	await close();
}
