import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryStorage } from './helpers/kioskCatalog';
import { handleOwnerKioskCatalogRequest } from '../lib/server/kiosk/kioskCatalogCommand';
import { parseKioskCatalogCommand } from '../lib/server/kiosk/kioskCatalogParse';
import { recordKioskCatalogCommand } from '../lib/server/kiosk/kioskCatalogRecord';

const NOW = '2026-12-01T03:00:00.000Z';

const recipeInput = (rows: Array<Record<string, unknown>>) => ({
	action: 'recipe',
	produk_id: 'p1',
	expected_recipe_version: 'r0',
	fields: { harga: 17000 },
	rows
});

const row = (overrides: Record<string, unknown> = {}) => ({
	id: 'r1',
	bahan_id: 'b1',
	porsi: 'reguler',
	jumlah_per_item: 10,
	jumlah_dasar_per_item: 12,
	...overrides
});

const trackedSeed = (recipe: unknown = [{ ingredientId: 'b1', amount: 10, porsi: 'reguler' }]) => ({
	'shift:active': { id: 'shift-1' },
	'inventory:mode': 'tracked',
	'inventory:product:p1': { id: 'p1', remaining: null, recipe },
	'inventory:ingredient:b1': 100
});

test('perintah recipe memvalidasi porsi, takaran, dan duplikasi', () => {
	const parsed = parseKioskCatalogCommand(recipeInput([row()]), NOW);
	assert.deepEqual(parsed, {
		action: 'recipe',
		produk_id: 'p1',
		expected_recipe_version: 'r0',
		rows: [
			{
				id: 'r1',
				bahan_id: 'b1',
				porsi: 'reguler',
				jumlah_per_item: 10,
				satuan_resep: null,
				jumlah_dasar_per_item: 12
			}
		],
		fields: { harga: 17000, updated_at: NOW }
	});
	assert.throws(() => parseKioskCatalogCommand(recipeInput([]), NOW), /Jumlah baris resep/);
	assert.throws(
		() => parseKioskCatalogCommand(recipeInput([row({ porsi: 'besar' })]), NOW),
		/Porsi resep tidak valid/
	);
	assert.throws(
		() => parseKioskCatalogCommand(recipeInput([row({ jumlah_per_item: 0 })]), NOW),
		/Takaran resep harus lebih besar dari 0/
	);
	assert.throws(
		() => parseKioskCatalogCommand(recipeInput([row(), row({ id: 'r2' })]), NOW),
		/Resep duplikat/
	);
});

test('koordinator membandingkan semua ID meski ID terkecil tidak berubah', async () => {
	const { storage, data } = memoryStorage({ ...trackedSeed(), 'inventory:mode': 'ignored' });
	const command = recipeInput([row({ id: '2' }), row({ id: '10', porsi: 'jumbo' })]);
	await recordKioskCatalogCommand(storage, command, NOW);
	data.set('projection:ack', 1);
	const save = (expected_recipe_version: string) =>
		recordKioskCatalogCommand(storage, { ...recipeInput([row()]), expected_recipe_version }, NOW);
	await assert.rejects(
		() => save('10'),
		(error: { status?: number }) => error.status === 409
	);
	assert.equal((await save('10,2')).sequence, 2);
});

test('versi wajib dan batas 100 baris berlaku untuk gabungan reguler dan jumbo', () => {
	const rows = Array.from({ length: 101 }, (_, i) =>
		row({
			id: 'r' + i,
			bahan_id: 'b' + (i % 50),
			porsi: i < 50 ? 'reguler' : 'jumbo'
		})
	);
	for (const count of [99, 100]) {
		const command = parseKioskCatalogCommand(recipeInput(rows.slice(0, count)), NOW);
		assert.ok(command.action === 'recipe');
		assert.equal(command.rows.length, count);
	}
	assert.throws(() => parseKioskCatalogCommand(recipeInput(rows), NOW), /Jumlah baris resep/);
	for (const expected_recipe_version of [
		undefined,
		null,
		'x'.repeat(101),
		'r2,r1',
		'r1,r1',
		'r1,',
		rows
			.map(({ id }) => id)
			.sort()
			.join(',')
	]) {
		assert.throws(
			() => parseKioskCatalogCommand({ ...recipeInput([row()]), expected_recipe_version }, NOW),
			/Versi resep/
		);
	}
});

test('proyeksi terlambat mengunci resep sampai D1 sinkron, termasuk saat respons hilang', async () => {
	for (const mode of ['tracked', 'ignored']) {
		const { storage, data } = memoryStorage({ ...trackedSeed(), 'inventory:mode': mode });
		const save = (version: string, id: string) =>
			handleOwnerKioskCatalogRequest(
				storage,
				{
					...recipeInput([row({ id })]),
					expected_recipe_version: version
				},
				undefined,
				async () => {
					throw new Error('D1 offline');
				}
			);
		const status = () =>
			handleOwnerKioskCatalogRequest(
				storage,
				{ action: 'recipe_status', produk_id: 'p1' },
				undefined,
				async () => assert.fail()
			);
		const first = await save('r0', 'r1');
		assert.equal(first.status, 200);
		assert.deepEqual(await first.json(), { ok: true, sequence: 1, pending_sync: true });
		assert.equal((await status()).status, 409);
		assert.equal((await save('r0', 'r2')).status, 409);
		assert.equal((await save('r1', 'r2')).status, 409);
		assert.equal(data.get('projection:tail'), 1);
		data.set('projection:ack', 1);
		assert.equal((await status()).status, 200);
		assert.equal((await save('r0', 'r2')).status, 409);
		assert.equal((await save('r1', 'r2')).status, 200);
		assert.equal(data.get('projection:tail'), 2);
	}
});

test('harga yang ditolak tidak mengubah resep atau antrean proyeksi', async () => {
	const { storage, data } = memoryStorage(trackedSeed());
	await assert.rejects(
		recordKioskCatalogCommand(storage, { ...recipeInput([row()]), fields: { harga: -1 } }, NOW),
		/Harga produk/
	);
	assert.deepEqual(data.get('inventory:product:p1'), trackedSeed()['inventory:product:p1']);
	assert.equal(data.has('projection:tail'), false);
});

test('recipe tracked mengganti takaran dasar di inventaris koordinator', async () => {
	const { storage, data } = memoryStorage(trackedSeed());
	const result = await recordKioskCatalogCommand(storage, recipeInput([row()]), NOW);
	assert.equal(result.sequence, 1);
	assert.deepEqual(data.get('inventory:product:p1'), {
		id: 'p1',
		remaining: null,
		recipe: [{ ingredientId: 'b1', amount: 12, porsi: 'reguler' }]
	});
});

test('recipe ditolak untuk produk tanpa pelacakan bahan atau bahan yang tidak ada', async () => {
	const noTracking = memoryStorage(trackedSeed(null));
	await assert.rejects(
		recordKioskCatalogCommand(noTracking.storage, recipeInput([row()]), NOW),
		(error: { status?: number }) => error.status === 409
	);
	const missingIngredient = memoryStorage(trackedSeed());
	await assert.rejects(
		recordKioskCatalogCommand(
			missingIngredient.storage,
			recipeInput([row({ bahan_id: 'x' })]),
			NOW
		),
		(error: { status?: number }) => error.status === 409
	);
	assert.equal(missingIngredient.data.get('projection:tail'), undefined, 'tidak ada outbox');
});

test('recipe mode ignored hanya masuk outbox tanpa menyentuh inventaris', async () => {
	const { storage, data } = memoryStorage({
		'shift:active': { id: 'shift-1' },
		'inventory:mode': 'ignored'
	});
	const result = await recordKioskCatalogCommand(storage, recipeInput([row()]), NOW);
	assert.equal(result.sequence, 1);
	assert.equal(data.has('inventory:product:p1'), false);
});
