import {
	activeHolds,
	dropHold,
	heldQuantities,
	holdIdentity,
	MAX_HELD_ORDERS,
	parseHold,
	saveHold,
	selection
} from '../kiosk/webStockHolds';
import type { DurableObjectStorage } from '@cloudflare/workers-types';
import { branchContext, getD1Database } from '../branchResolver';
import { parseKioskSaleLines } from '$lib/utils/kioskSaleInput';
import { hasKioskFence } from '../kiosk/kioskFence';
import { requestKioskOwner } from '../kiosk/kioskOwnerClient';
import {
	readKioskInventorySeed,
	checkInventory,
	KIOSK_INVENTORY_MODE,
	ingredientKey
} from '../kiosk/kioskInventory';
import { KIOSK_RECONCILIATION_PENDING } from '../kiosk/kioskProjectionQueue';
import { CheckoutDomainError } from '../checkout/utils';
import { DomainError } from '../domainError';
import { branchForOutlet } from './mapping';

export const WEB_STOCK_CHECK = '/web-orders/stock';

function stockLines(raw: unknown) {
	try {
		return parseKioskSaleLines(raw).map((line) => {
			if (!line.productId) throw new Error('Produk wajib diisi');
			return {
				product_id: line.productId,
				jumlah: line.qty,
				porsi: line.portion,
				add_on_ids: line.addOnIds
			};
		});
	} catch {
		throw new DomainError(400, 'Daftar pesanan tidak valid.');
	}
}

/** `held` berisi pesanan web lain yang masih terbuka, urut dari yang paling lama. */
function stockRequest(raw: unknown) {
	const { items, held, heldIds, reservation } = (raw ?? {}) as {
		items?: unknown;
		held?: unknown;
		heldIds?: unknown;
		reservation?: unknown;
	};
	if (!Array.isArray(held) || held.length > MAX_HELD_ORDERS)
		throw new DomainError(400, 'Daftar pesanan tidak valid.');
	if (
		heldIds !== undefined &&
		(!Array.isArray(heldIds) ||
			heldIds.length !== held.length ||
			!heldIds.every((id) => typeof id === 'string' && /^ZT-[A-Z2-9]{6}$/.test(id)) ||
			new Set(heldIds).size !== heldIds.length)
	)
		throw new DomainError(400, 'Daftar reservasi tidak valid.');
	return {
		items: stockLines(items),
		held: held.map(stockLines),
		heldIds: heldIds as string[] | undefined,
		reservation: reservation === undefined ? undefined : parseHold(reservation, Date.now())
	};
}

/**
 * Hitung sisa stok seolah kasir menerima pesanan terbuka lebih dulu. Pesanan lama yang sudah
 * tidak bisa dipenuhi dilewati, supaya tidak ikut menutup produk lain.
 * Reservasi koordinator lebih dahulu mengunci jumlah produk dan bahan tanpa mengurangi saldo.
 */
async function available(
	read: Parameters<typeof checkInventory>[0],
	{ items, held, heldIds }: ReturnType<typeof stockRequest>,
	locked: ReadonlyMap<string, number> = new Map(),
	known: ReadonlySet<string> = new Set()
) {
	const taken = new Map<string, unknown>();
	const remaining = async <T>(key: string) =>
		taken.has(key) ? (taken.get(key) as T) : read<T>(key);
	const fits = async (lines: typeof items) => {
		try {
			const plan = await checkInventory(remaining, lines, locked);
			for (const [key, balance] of plan?.balances ?? []) taken.set(key, balance);
			for (const [id, product] of plan?.products ?? [])
				taken.set('inventory:product:' + id, product);
			return plan?.demand ?? new Map<string, number>();
		} catch (error) {
			if (error instanceof CheckoutDomainError && error.status === 409) return null;
			throw error;
		}
	};
	for (const [index, order] of held.entries()) {
		const id = heldIds?.[index];
		if (
			id &&
			(known.has(id) ||
				(await read('sale:request:web:' + id)) ||
				(await read('sale:rejected:web:' + id)))
		)
			continue;
		await fits(order);
	}
	return fits(items);
}

type StockResult = { available: boolean; reservedOrderId?: string };

/** Baca saldo koordinator dalam satu snapshot. Tidak menulis stok atau membuat penjualan. */
export async function checkCoordinatorStock(
	storage: Pick<DurableObjectStorage, 'transaction'>,
	input: unknown
) {
	try {
		const response = await storage.transaction(async (tx): Promise<StockResult> => {
			if (input && typeof input === 'object' && 'release' in input) {
				const release = holdIdentity(input.release);
				await dropHold(tx, release.orderId, release.token);
				return { available: true };
			}
			const wanted = stockRequest(input);
			const mode = await tx.get(KIOSK_INVENTORY_MODE);
			if (
				(await tx.get(KIOSK_RECONCILIATION_PENDING)) ||
				!mode ||
				(wanted.reservation && mode !== 'tracked')
			)
				throw new DomainError(503, 'Stok sedang disinkronkan.');
			const active = await activeHolds(tx, Date.now());
			const hold = wanted.reservation;
			const cart = selection(wanted.items);
			const locked = await heldQuantities(
				tx,
				active,
				hold ? { ...hold, selection: cart } : undefined
			);
			const known = new Set(active.map((h) => h.orderId));
			if (hold && known.has(hold.orderId))
				return { available: true, reservedOrderId: hold.orderId };
			const demand = await available((key) => tx.get(key), wanted, locked, known);
			if (!demand) return { available: false };
			if (!hold) return { available: true };
			await saveHold(tx, active, hold, { selection: cart, quantities: [...demand] });
			return { available: true, reservedOrderId: hold.orderId };
		});
		return Response.json(response);
	} catch (error) {
		if (error instanceof DomainError)
			return Response.json({ message: error.message }, { status: error.status });
		return Response.json({ message: 'Stok belum bisa diperiksa.' }, { status: 503 });
	}
}

export async function checkWebStock(
	platform: App.Platform | undefined,
	outlet: string,
	raw: unknown
): Promise<StockResult> {
	const id = branchForOutlet(outlet);
	if (!id || (platform?.env.BRANCH_ACCOUNT_IDENTITY && platform.env.BRANCH_ACCOUNT_IDENTITY !== id))
		throw new DomainError(404, 'Outlet tidak dikenal.');
	const branch = branchContext(id);
	const db = getD1Database(platform?.env, branch);
	if (await hasKioskFence(db, branch)) {
		const result = await requestKioskOwner<StockResult>(
			platform,
			branch,
			WEB_STOCK_CHECK,
			raw,
			'Stok belum bisa diperiksa.'
		);
		if (typeof result?.available !== 'boolean')
			throw new DomainError(503, 'Jawaban stok tidak valid.');
		return result.reservedOrderId
			? { available: result.available, reservedOrderId: result.reservedOrderId }
			: { available: result.available };
	}
	// A legacy D1 checkout cannot honor a hold against a concurrent cashier sale.
	if (raw && typeof raw === 'object' && ('reservation' in raw || 'release' in raw))
		throw new DomainError(503, 'Reservasi memerlukan koordinator stok.');
	const wanted = stockRequest(raw);
	const seed = await readKioskInventorySeed(db, branch);
	if (seed.mode === 'ignored') return { available: true };
	const snapshot = new Map<string, unknown>([[KIOSK_INVENTORY_MODE, seed.mode]]);
	for (const product of seed.products) snapshot.set('inventory:product:' + product.id, product);
	for (const row of seed.ingredients) snapshot.set(ingredientKey(row.id), row.remaining);
	for (const extra of seed.addOns) snapshot.set('inventory:extra:' + extra.id, extra);
	return {
		available: Boolean(
			await available(async <T>(key: string) => snapshot.get(key) as T | undefined, wanted)
		)
	};
}
