import { assertRecipeAvailable } from './webStockHolds';
import type { DurableObjectStorage } from '@cloudflare/workers-types';
import { recipeVersion } from '../../utils/recipeVersion';
import { DomainError } from '../domainError';
import { parseKioskCatalogCommand, type KioskCatalogCommand } from './kioskCatalogParse';
import { ingredientKey, KIOSK_INVENTORY_MODE, type ProductStock } from './kioskInventory';
import { enqueueKioskProjection, KIOSK_RECONCILIATION_PENDING } from './kioskProjectionQueue';

export interface KioskCatalogRecord {
	command: KioskCatalogCommand;
	sequence: number;
}

export type KioskCatalogStorage = Pick<DurableObjectStorage, 'get' | 'transaction'>;

const recipeKey = (id: string) => 'catalog:recipe-version:' + id;

export async function checkRecipeProjection(storage: Pick<KioskCatalogStorage, 'get'>, id: string) {
	const latest = await storage.get<{ sequence: number; version: string }>(recipeKey(id));
	if (latest && latest.sequence > ((await storage.get<number>('projection:ack')) ?? 0))
		throw new DomainError(
			409,
			'Resep sedang disinkronkan. Buka kembali menu setelah sinkronisasi selesai.'
		);
	return latest;
}

export async function recordKioskCatalogCommand(
	storage: KioskCatalogStorage,
	raw: unknown,
	nowIso: string,
	alarmAt?: number
): Promise<{ sequence: number; command: KioskCatalogCommand }> {
	const command = parseKioskCatalogCommand(raw, nowIso);
	return storage.transaction(async (tx) => {
		const [mode, shift, openPolicy, reconciliation] = await Promise.all([
			tx.get(KIOSK_INVENTORY_MODE),
			tx.get('shift:active'),
			tx.get('shift:open-policy'),
			tx.get(KIOSK_RECONCILIATION_PENDING)
		]);
		if (shift === undefined || openPolicy === 'rolled-back') {
			throw new DomainError(503, 'Koordinator cabang belum siap.');
		}
		if (reconciliation) {
			throw new DomainError(
				409,
				'Perubahan katalog dijeda sementara selama rekonsiliasi stok berlangsung.'
			);
		}
		if (command.action === 'insert' && mode === 'tracked') {
			for (const row of command.rows) {
				const existing = await tx.get('inventory:product:' + row.id);
				if (existing === undefined) {
					await tx.put('inventory:product:' + row.id, {
						id: row.id,
						remaining: null,
						recipe: null
					});
				}
			}
		}
		if (command.action === 'recipe') {
			// Pemeriksaan dan perubahan versi berada dalam transaksi yang sama dengan stok dan outbox.
			const latest = await checkRecipeProjection(tx, command.produk_id);
			if (latest && latest.version !== command.expected_recipe_version)
				throw new DomainError(409, 'Resep sudah berubah. Buka kembali menu sebelum menyimpan.');
		}
		if (command.action === 'recipe' && mode === 'tracked') {
			await assertRecipeAvailable(tx, command.produk_id);
			const key = 'inventory:product:' + command.produk_id;
			const product = await tx.get<ProductStock>(key);
			if (!product || product.recipe === null) {
				throw new DomainError(
					409,
					'Resep hanya bisa diubah untuk produk dengan pelacakan bahan di kios'
				);
			}
			for (const id of new Set(command.rows.map((row) => row.bahan_id))) {
				if ((await tx.get(ingredientKey(id))) === undefined) {
					throw new DomainError(409, 'Bahan belum tersedia di stok kios.');
				}
			}
			await tx.put(key, {
				...product,
				recipe: command.rows.map((row) => ({
					ingredientId: row.bahan_id,
					amount: row.jumlah_dasar_per_item,
					porsi: row.porsi
				}))
			});
		}
		const nextSeq = ((await tx.get<number>('projection:tail')) ?? 0) + 1;
		const key = `catalog:change:${nextSeq}`;
		const sequence = await enqueueKioskProjection(tx, 'catalog-updated', key, alarmAt);
		if (command.action === 'recipe') {
			await tx.put(recipeKey(command.produk_id), {
				sequence,
				version: recipeVersion(command.rows)
			});
		}
		await tx.put(key, { command, sequence } satisfies KioskCatalogRecord);
		return { sequence, command };
	});
}
