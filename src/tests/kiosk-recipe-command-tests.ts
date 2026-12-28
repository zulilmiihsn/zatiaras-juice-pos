import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DurableObjectStorage } from '@cloudflare/workers-types';
import {
	parseKioskCatalogCommand,
	recordKioskCatalogCommand
} from '../lib/server/kiosk/kioskCatalogCommand';

const NOW = '2026-12-01T03:00:00.000Z';

const recipeInput = (rows: Array<Record<string, unknown>>) => ({
	action: 'recipe',
	produk_id: 'p1',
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

/** Storage Durable Object palsu: cukup untuk transaction, get, dan put. */
function memoryStorage(initial: Record<string, unknown>) {
	const data = new Map<string, unknown>(Object.entries(initial));
	const storage = {
		get: async (key: string) => data.get(key),
		put: async (key: string, value: unknown) => {
			data.set(key, value);
		},
		transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(storage)
	};
	return { storage: storage as unknown as DurableObjectStorage, data };
}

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
