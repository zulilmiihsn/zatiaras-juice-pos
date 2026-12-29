import type { DurableObjectTransaction } from '@cloudflare/workers-types';
import { CheckoutDomainError } from '../checkout/utils';
import type { PosTransactionItemInput } from '../checkout/types';
import { DomainError } from '../domainError';

type Tx = Pick<DurableObjectTransaction, 'get' | 'put' | 'delete'>;
export type Hold = { orderId: string; token: string; expiresAt: number };
type Claim = { quantities: [string, number][]; selection: string };
const INDEX = 'inventory:web-holds';
const key = (id: string) => 'inventory:web-hold:' + id;
export const MAX_HELD_ORDERS = 100;
const invalid = () => new DomainError(400, 'Data reservasi tidak valid.');
export function holdIdentity(raw: unknown) {
	const { orderId, token } = (raw ?? {}) as Partial<Hold>;
	if (
		typeof orderId !== 'string' ||
		!/^ZT-[A-Z2-9]{6}$/.test(orderId) ||
		typeof token !== 'string' ||
		!/^[-a-zA-Z0-9_]{16,128}$/.test(token)
	)
		throw invalid();
	return { orderId, token };
}
export function parseHold(raw: unknown, now: number): Hold {
	const { expiresAt } = (raw ?? {}) as Partial<Hold>;
	if (
		typeof expiresAt !== 'number' ||
		!Number.isSafeInteger(expiresAt) ||
		expiresAt <= now ||
		expiresAt > now + 31 * 60_000
	)
		throw invalid();
	return { ...holdIdentity(raw), expiresAt };
}

// The index contains only IDs and deadlines; the per-order claims stay below the storage value limit.
export async function activeHolds(tx: Tx, now: number) {
	const entries = (await tx.get<Hold[]>(INDEX)) ?? [];
	const active = entries.filter((h) => h.expiresAt > now);
	if (active.length !== entries.length) {
		for (const h of entries) if (h.expiresAt <= now) await tx.delete(key(h.orderId));
		await tx.put(INDEX, active);
	}
	return active;
}

export async function dropHold(tx: Tx, orderId: string, token?: string) {
	const holds = (await tx.get<Hold[]>(INDEX)) ?? [];
	const found = holds.find((h) => h.orderId === orderId);
	if (!found) return;
	if (token !== undefined && found.token !== token)
		throw new DomainError(409, 'Reservasi dimiliki percobaan lain.');
	await tx.delete(key(orderId));
	await tx.put(
		INDEX,
		holds.filter((h) => h.orderId !== orderId)
	);
}

export function selection(items: PosTransactionItemInput[]) {
	return JSON.stringify(
		items.map((item) => [
			item.product_id,
			item.jumlah,
			item.porsi ?? 'reguler',
			[...(item.add_on_ids ?? [])].map(String).sort()
		])
	);
}

export async function saveHold(tx: Tx, active: Hold[], hold: Hold, claim: Claim) {
	if (active.length >= MAX_HELD_ORDERS) throw new DomainError(503, 'Antrean reservasi penuh.');
	if (
		(await tx.get('sale:request:web:' + hold.orderId)) ||
		(await tx.get('sale:rejected:web:' + hold.orderId))
	)
		throw new DomainError(409, 'Pesanan telah diproses.');
	await tx.put(key(hold.orderId), claim);
	await tx.put(INDEX, [...active, hold]);
}

export async function assertRecipeAvailable(tx: Tx, productId: string) {
	for (const hold of await activeHolds(tx, Date.now())) {
		const row = await tx.get<Claim>(key(hold.orderId));
		if (!row) throw new DomainError(503, 'Reservasi tidak dapat diverifikasi.');
		const items = JSON.parse(row.selection) as [string, ...unknown[]][];
		if (items.some(([id]) => id === productId))
			throw new DomainError(
				409,
				'Tunggu pesanan online untuk menu ini selesai sebelum mengganti resep.'
			);
	}
}

export async function heldQuantities(
	tx: Tx,
	active: Hold[],
	own?: { orderId: string; selection: string; token?: string; expiresAt?: number }
) {
	const quantities = new Map<string, number>();
	for (const hold of active) {
		const claim = await tx.get<Claim>(key(hold.orderId));
		if (!claim) throw new DomainError(503, 'Reservasi tidak dapat diverifikasi.');
		if (hold.orderId === own?.orderId) {
			if (
				claim.selection !== own.selection ||
				(own.token !== undefined && (hold.token !== own.token || hold.expiresAt !== own.expiresAt))
			)
				throw new CheckoutDomainError(409, 'Reservasi berbeda dari pesanan.');
			continue;
		}
		for (const [id, amount] of claim.quantities)
			quantities.set(id, (quantities.get(id) ?? 0) + amount);
	}
	return quantities;
}
