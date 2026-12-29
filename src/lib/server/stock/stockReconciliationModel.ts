import { createHash } from 'node:crypto';
import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from '$lib/server/branchResolver';
import type { StockPolicyActor } from '$lib/server/stock/stockPolicy';
import { isOwnerRole } from '$lib/utils/roles';
import { DomainError } from '$lib/server/domainError';

export type StockReconciliationStatus = 'draft' | 'ready' | 'applied' | 'cancelled';
type StockReconciliationEntityType = 'produk' | 'bahan';

export type StockReconciliationItem = {
	job_id: string;
	cabang_id: string;
	entity_type: StockReconciliationEntityType;
	entity_id: string;
	counted_quantity: number | null;
};

export type StockReconciliationJob = {
	id: string;
	cabang_id: string;
	expected_policy_revision: number;
	status: StockReconciliationStatus;
	inventory_fingerprint: string;
	created_by: string;
	created_at: string;
	finalized_at: string | null;
	items: StockReconciliationItem[];
};

export type StockReconciliationCountInput = {
	entityType: StockReconciliationEntityType;
	entityId: string;
	countedQuantity: number;
};

export type InventoryRow = {
	entityType: StockReconciliationEntityType;
	entityId: string;
	quantity: number;
	marker: string;
};

type ProductInventoryRow = {
	id: string;
	quantity: number;
	updated_at: string | null;
	lacak_stok: number | null;
	is_active: number | null;
};

type IngredientInventoryRow = {
	id: string;
	quantity: number;
	updated_at: string | null;
	is_active: number | null;
};

export type JobRow = Omit<StockReconciliationJob, 'items'>;

export const MAX_COUNT_CHUNK = 100;
const MARKER_SEPARATOR = '\u001f';

export class StockReconciliationError extends DomainError {
	override readonly status: 400 | 404 | 409;

	constructor(message: string, status: 400 | 404 | 409) {
		super(status, message);
		this.name = 'StockReconciliationError';
		this.status = status;
	}
}

export function requireOwner(actor: StockPolicyActor): void {
	if (!isOwnerRole(actor.role)) {
		throw new StockReconciliationError(
			'Hanya pemilik yang dapat menjalankan rekonsiliasi stok',
			409
		);
	}
}

function rowsFrom<T>(result: { results?: T[] }): T[] {
	return Array.isArray(result.results) ? result.results : [];
}

function sortInventory(left: InventoryRow, right: InventoryRow): number {
	if (left.entityType !== right.entityType) return left.entityType < right.entityType ? -1 : 1;
	if (left.entityId === right.entityId) return 0;
	return left.entityId < right.entityId ? -1 : 1;
}

export function computeInventoryFingerprint(rows: InventoryRow[]): string {
	const canonical = [...rows]
		.sort(sortInventory)
		.map((row) => [row.entityType, row.entityId, row.marker]);
	return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export async function loadInventorySnapshot(
	db: D1Database,
	branch: BranchContext
): Promise<InventoryRow[]> {
	// Snapshot policy: every tracked product (active or inactive), plus every active ingredient.
	// Ingredients used only for costing remain relevant inventory while active, even without a recipe.
	const [productResult, ingredientResult] = await Promise.all([
		db
			.prepare(
				`SELECT id, COALESCE(stok, 0) AS quantity, updated_at,
					COALESCE(lacak_stok, 0) AS lacak_stok, COALESCE(is_active, 1) AS is_active
				 FROM produk
				 WHERE cabang_id = ? AND lacak_stok = 1`
			)
			.bind(branch)
			.all<ProductInventoryRow>(),
		db
			.prepare(
				`SELECT id, stok_saat_ini AS quantity, updated_at,
					COALESCE(is_active, 1) AS is_active
				 FROM bahan
				 WHERE cabang_id = ? AND COALESCE(is_active, 1) = 1`
			)
			.bind(branch)
			.all<IngredientInventoryRow>()
	]);

	const products = rowsFrom(productResult).map((row): InventoryRow => {
		const quantity = Number(row.quantity);
		if (!Number.isFinite(quantity) || !Number.isInteger(quantity) || quantity < 0) {
			throw new StockReconciliationError('Saldo produk tidak valid untuk rekonsiliasi', 409);
		}
		return {
			entityType: 'produk',
			entityId: row.id,
			quantity,
			marker: `${row.updated_at ?? ''}${MARKER_SEPARATOR}${Number(row.lacak_stok ?? 0)}${MARKER_SEPARATOR}${Number(row.is_active ?? 1)}`
		};
	});
	const ingredients = rowsFrom(ingredientResult).map((row): InventoryRow => {
		const quantity = Number(row.quantity);
		if (!Number.isFinite(quantity) || quantity < 0) {
			throw new StockReconciliationError('Saldo bahan tidak valid untuk rekonsiliasi', 409);
		}
		return {
			entityType: 'bahan',
			entityId: row.id,
			quantity,
			marker: `${row.updated_at ?? ''}${MARKER_SEPARATOR}${Number(row.is_active ?? 1)}`
		};
	});
	return [...products, ...ingredients].sort(sortInventory);
}

export async function loadJobRow(
	db: D1Database,
	branch: BranchContext,
	jobId: string
): Promise<JobRow> {
	const row = await db
		.prepare(
			`SELECT id, cabang_id, expected_policy_revision, status, inventory_fingerprint,
				created_by, created_at, finalized_at
			 FROM stock_reconciliations
			 WHERE cabang_id = ? AND id = ?
			 LIMIT 1`
		)
		.bind(branch, jobId)
		.first<JobRow>();
	if (!row) throw new StockReconciliationError('Job rekonsiliasi tidak ditemukan', 404);
	return row;
}

export async function loadItems(
	db: D1Database,
	branch: BranchContext,
	jobId: string
): Promise<StockReconciliationItem[]> {
	const result = await db
		.prepare(
			`SELECT job_id, cabang_id, entity_type, entity_id, counted_quantity
			 FROM stock_reconciliation_items
			 WHERE cabang_id = ? AND job_id = ?
			 ORDER BY entity_type, entity_id`
		)
		.bind(branch, jobId)
		.all<StockReconciliationItem>();
	return rowsFrom(result).map((row) => ({
		...row,
		counted_quantity: row.counted_quantity === null ? null : Number(row.counted_quantity)
	}));
}

export async function loadStockReconciliation(
	db: D1Database,
	branch: BranchContext,
	jobId: string
): Promise<StockReconciliationJob> {
	const [job, items] = await Promise.all([
		loadJobRow(db, branch, jobId),
		loadItems(db, branch, jobId)
	]);
	return { ...job, items };
}

export function conflictFromDatabase(error: unknown): never {
	const message = error instanceof Error ? error.message : String(error);
	if (
		/STOCK_RECONCILIATION|RECONCILIATION_MUTATION|PRODUCT_STOCK_MISMATCH|UNIQUE constraint failed: stock_reconciliations\.cabang_id/.test(
			message
		)
	) {
		throw new StockReconciliationError(
			'Rekonsiliasi berubah atau inventaris tidak lagi cocok. Muat ulang lalu coba lagi.',
			409
		);
	}
	throw error;
}
