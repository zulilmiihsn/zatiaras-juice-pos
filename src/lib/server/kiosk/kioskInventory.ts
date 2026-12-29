import { activeHolds, dropHold, heldQuantities, selection } from './webStockHolds';
import type { D1Database, DurableObjectTransaction } from '@cloudflare/workers-types';
import type { BranchContext } from '../branchResolver';
import { loadStockPolicy, type StockPolicyMode } from '../stock/stockPolicy';
import { CheckoutDomainError, normalizeCost } from '../checkout/utils';
import { DomainError } from '../domainError';
import { selectRecipe } from '../checkout/financials';
import type { PosTransactionItemInput } from '../checkout/types';

/**
 * Cabang terkoordinasi tidak bisa menghapus baris produk secara fisik. Tipe ini membedakan menu
 * yang dihapus dari menu yang hanya sedang habis (keduanya is_active = 0).
 */
export const DELETED_PRODUCT_TYPE = 'dihapus';
export const KIOSK_INVENTORY_MODE = 'inventory:mode';
export const ingredientKey = (id: string) => `inventory:ingredient:${id}`;
type IngredientUse = { ingredientId: string; amount: number };
type RecipeUse = IngredientUse & { porsi?: string | null };
export type ProductStock = { id: string; remaining: number | null; recipe: RecipeUse[] | null };
export interface KioskInventorySeed {
	mode: StockPolicyMode;
	products: ProductStock[];
	ingredients: Array<{ id: string; remaining: number }>;
	addOns: Array<{ id: string; usage: IngredientUse | null }>;
}

/** Only call after legacy checkout is fenced and stock is reconciled. */
export async function readKioskInventorySeed(
	db: D1Database,
	branch: BranchContext
): Promise<KioskInventorySeed> {
	const policy = await loadStockPolicy(db, branch);
	if (policy.mode === 'ignored')
		return { mode: 'ignored', products: [], ingredients: [], addOns: [] };
	const [products, ingredients, recipes, addOns] = await db.batch<{
		id: string;
		stok?: number | null;
		lacak_stok?: number;
		lacak_bahan?: number;
		bahan_id?: string | null;
		amount?: number | null;
		porsi?: string | null;
	}>([
		db
			.prepare(
				'SELECT id, stok, lacak_stok, lacak_bahan FROM produk WHERE cabang_id=? AND tipe IS NOT ?'
			)
			.bind(branch, DELETED_PRODUCT_TYPE),
		db
			.prepare('SELECT id, stok_saat_ini AS amount FROM bahan WHERE cabang_id=? AND is_active=1')
			.bind(branch),
		db
			.prepare(
				`SELECT rp.produk_id AS id, rp.bahan_id, rp.porsi, COALESCE(rp.jumlah_dasar_per_item,rp.jumlah_per_item) AS amount
			FROM resep_produk rp JOIN bahan b ON b.id=rp.bahan_id AND b.cabang_id=rp.cabang_id
			WHERE rp.cabang_id=? AND b.is_active=1`
			)
			.bind(branch),
		db
			.prepare(
				`SELECT id, bahan_id, COALESCE(jumlah_dasar_per_item,jumlah_bahan) AS amount
			FROM tambahan WHERE cabang_id=? AND is_active=1`
			)
			.bind(branch)
	]);
	const grouped = new Map<string, RecipeUse[]>();
	for (const row of recipes.results) {
		if (!row.bahan_id) continue;
		const group = grouped.get(row.id) ?? [];
		group.push({ ingredientId: row.bahan_id, amount: Number(row.amount), porsi: row.porsi });
		grouped.set(row.id, group);
	}
	return {
		mode: 'tracked',
		products: products.results.map((row) => {
			const remaining = row.lacak_stok === 1 ? Number(row.stok ?? 0) : null;
			if (remaining !== null && (!Number.isSafeInteger(remaining) || remaining < 0))
				throw new Error('Stok awal produk kios belum direkonsiliasi');
			return {
				id: row.id,
				remaining,
				recipe: row.lacak_bahan === 1 ? (grouped.get(row.id) ?? []) : null
			};
		}),
		ingredients: ingredients.results.map((row) => {
			const remaining = Number(row.amount ?? 0);
			if (!Number.isFinite(remaining) || remaining < 0)
				throw new Error('Stok awal bahan kios belum direkonsiliasi');
			return { id: row.id, remaining };
		}),
		addOns: addOns.results.map((row) => ({
			id: row.id,
			usage: row.bahan_id ? { ingredientId: row.bahan_id, amount: Number(row.amount) } : null
		}))
	};
}

export async function seedKioskInventory(tx: DurableObjectTransaction, seed: KioskInventorySeed) {
	for (const product of seed.products) await tx.put('inventory:product:' + product.id, product);
	for (const ingredient of seed.ingredients)
		await tx.put(ingredientKey(ingredient.id), ingredient.remaining);
	for (const addOn of seed.addOns) await tx.put('inventory:extra:' + addOn.id, addOn);
	await tx.put(KIOSK_INVENTORY_MODE, seed.mode);
}

export async function applyKioskIngredientMovement(
	tx: DurableObjectTransaction,
	ingredientId: string,
	delta: number
) {
	const key = ingredientKey(ingredientId);
	const before = await tx.get<number>(key);
	if (before === undefined || !Number.isFinite(before) || before < 0)
		throw new DomainError(409, 'Bahan belum tersedia di stok kios.');
	const after = before + delta;
	if (!Number.isFinite(after) || after < 0)
		throw new DomainError(409, 'Stok bahan tidak cukup untuk pengurangan.');
	if (delta < 0) {
		const holds = await activeHolds(tx, Date.now());
		const locked = await heldQuantities(tx, holds);
		if (after < (locked.get(key) ?? 0))
			throw new DomainError(409, 'Bahan masih dialokasikan untuk pesanan online.');
	}
	await tx.put(key, after);
	return { before, after };
}

/** A single storage transaction owns availability, receipt, and outbox. */
export async function reserveKioskInventory(
	tx: DurableObjectTransaction,
	items: PosTransactionItemInput[],
	webOrderId?: string
) {
	const active = await activeHolds(tx, Date.now());
	const held = await heldQuantities(
		tx,
		active,
		webOrderId ? { orderId: webOrderId, selection: selection(items) } : undefined
	);
	const plan = await checkInventory((key) => tx.get(key), items, held);
	if (webOrderId) await dropHold(tx, webOrderId);
	if (!plan) return 'ignored';
	const { products, balances } = plan;
	for (const [key, balance] of balances) await tx.put(key, balance);
	for (const [id, product] of products) {
		if (product.remaining !== null) await tx.put('inventory:product:' + id, product);
	}
	return 'tracked';
}

/** Satu perhitungan untuk pemeriksaan sebelum bayar dan reservasi akhir oleh kasir. */
export async function checkInventory(
	read: <T>(key: string) => Promise<T | undefined>,
	items: PosTransactionItemInput[],
	held: ReadonlyMap<string, number> = new Map()
) {
	const mode = await read<StockPolicyMode>(KIOSK_INVENTORY_MODE);
	if (mode === 'ignored') return null;
	if (mode !== 'tracked') throw new CheckoutDomainError(409, 'Stok kios belum disiapkan');
	const products = new Map<string, ProductStock>();
	const ingredientDemand = new Map<string, number>();
	const demand = new Map<string, number>();
	const extras = new Map<string, KioskInventorySeed['addOns'][number]>();
	function addUse(usage: IngredientUse, qty: number) {
		const total = (ingredientDemand.get(usage.ingredientId) ?? 0) + usage.amount * qty;
		if (!(usage.amount > 0) || !Number.isFinite(total))
			throw new CheckoutDomainError(409, 'Takaran bahan belum valid');
		ingredientDemand.set(usage.ingredientId, total);
	}
	for (const item of items) {
		const id = item.product_id;
		if (!id && item.nama_kustom) continue;
		if (!id) throw new CheckoutDomainError(409, 'Produk belum tersedia di stok kios');
		const product = products.get(id) ?? (await read<ProductStock>('inventory:product:' + id));
		if (!product) throw new CheckoutDomainError(409, 'Produk belum tersedia di stok kios');
		if (
			product.remaining !== null &&
			product.remaining < item.jumlah + (held.get('inventory:product:' + id) ?? 0)
		)
			throw new CheckoutDomainError(409, 'Stok produk kios tidak mencukupi');
		if (product.remaining !== null) {
			const key = 'inventory:product:' + id;
			demand.set(key, (demand.get(key) ?? 0) + item.jumlah);
		}
		products.set(id, {
			...product,
			remaining: product.remaining === null ? null : product.remaining - item.jumlah
		});
		if (product.recipe !== null) {
			const recipe = selectRecipe(product.recipe, item.porsi === 'jumbo');
			if (!recipe.length) throw new CheckoutDomainError(409, 'Resep bahan belum tersedia di kios');
			for (const row of recipe) addUse(row, item.jumlah);
		}
		for (const extraId of item.add_on_ids ?? []) {
			const key = String(extraId);
			const extra =
				extras.get(key) ??
				(await read<KioskInventorySeed['addOns'][number]>('inventory:extra:' + key));
			if (!extra) throw new CheckoutDomainError(409, 'Tambahan belum tersedia di stok kios');
			extras.set(key, extra);
			if (extra.usage) {
				const amount = normalizeCost(extra.usage.amount);
				if (amount > 0) addUse({ ...extra.usage, amount }, item.jumlah);
			}
		}
	}
	const balances = new Map<string, number>();
	for (const [id, qty] of ingredientDemand) {
		const key = ingredientKey(id);
		const remaining = await read<number>(key);
		if (remaining === undefined || remaining < qty + (held.get(key) ?? 0))
			throw new CheckoutDomainError(409, 'Stok bahan kios tidak mencukupi');
		balances.set(key, remaining - qty);
		demand.set(key, qty);
	}
	return { products, balances, demand };
}

export const CASHIER_AVAILABLE_STOCK = '/web-orders/available-stock';

// Read only reserved positions from the coordinator, since D1 may still be projecting prior sales.
export async function reservedStockBalances(tx: DurableObjectTransaction) {
	const held = await heldQuantities(tx, await activeHolds(tx, Date.now()));
	const balances: [string, number][] = [];
	for (const [key, amount] of held) {
		const value = await tx.get<ProductStock | number>(key);
		const remaining = typeof value === 'number' ? value : value?.remaining;
		if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < amount)
			throw new DomainError(503, 'Saldo reservasi belum dapat diverifikasi.');
		balances.push([key, remaining - amount]);
	}
	return balances;
}
