import { outletForBranch, type BranchId } from '../branchResolver';
import {
	WebOrderError,
	type FetchLike,
	type WebOrder,
	type WebOrderItem,
	type WebOrderState,
	type WebOrdersConfig
} from './types';

const REQUEST_TIMEOUT_MS = 4000;
const MIN_TOKEN_LENGTH = 24;
export const WEB_ORDER_ID = /^ZT-[A-Z2-9]{6}$/;

export function readWebOrdersToken(env: Record<string, unknown> | undefined): string | null {
	const token = typeof env?.WEB_ORDERS_TOKEN === 'string' ? env.WEB_ORDERS_TOKEN.trim() : '';
	return token.length >= MIN_TOKEN_LENGTH ? token : null;
}

/**
 * Konfigurasi sambungan ke situs pesan. Tertutup bila salah satu hilang atau URL bukan HTTPS
 * (kecuali localhost untuk pengembangan): token tidak boleh lewat jaringan tanpa enkripsi.
 */
export function readWebOrdersConfig(
	env: Record<string, unknown> | undefined
): WebOrdersConfig | null {
	const rawUrl = typeof env?.WEB_ORDERS_URL === 'string' ? env.WEB_ORDERS_URL.trim() : '';
	const token = readWebOrdersToken(env);
	if (!rawUrl || !token) return null;
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		return null;
	}
	const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
	if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return null;
	return { baseUrl: url.origin, token };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function parseItem(raw: unknown): WebOrderItem | null {
	if (!isRecord(raw)) return null;
	const qty = Number(raw.qty);
	const unitPrice = Number(raw.unitPrice);
	if (typeof raw.menuItemId !== 'string' || !raw.menuItemId) return null;
	const posProductId = raw.posProductId;
	if (
		posProductId !== undefined &&
		(typeof posProductId !== 'string' ||
			!posProductId ||
			posProductId !== posProductId.trim() ||
			posProductId.length > 128)
	)
		return null;
	if (!Number.isInteger(qty) || qty < 1 || qty > 99) return null;
	if (!Number.isFinite(unitPrice) || unitPrice < 0) return null;
	const pick = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
		allowed.includes(value as T) ? (value as T) : undefined;
	return {
		menuItemId: raw.menuItemId,
		...(posProductId === undefined ? {} : { posProductId }),
		name: typeof raw.name === 'string' ? raw.name : undefined,
		qty,
		unitPrice,
		size: pick(raw.size, ['REG', 'JUMBO'] as const),
		sweet: pick(raw.sweet, ['NORMAL', 'LESS', 'NONE'] as const),
		ice: pick(raw.ice, ['NORMAL', 'LESS', 'NONE'] as const)
	};
}

/** Satu pesanan dari API web. Bentuk yang tidak sah dibuang, bukan ditebak. */
export function parseWebOrder(raw: unknown): WebOrder | null {
	if (!isRecord(raw)) return null;
	const { id, outletId, state, name } = raw;
	if (typeof id !== 'string' || !WEB_ORDER_ID.test(id)) return null;
	if (typeof outletId !== 'string' || typeof name !== 'string') {
		return null;
	}
	if (state !== 'AWAITING_CASHIER' && state !== 'PAID') return null;
	const total = Number(raw.total);
	const uniqueCode = Number(raw.uniqueCode);
	const payTotal = Number(raw.payTotal);
	if (!Number.isInteger(total) || total <= 0) return null;
	if (state === 'PAID') {
		if (raw.uniqueCode !== 0 || raw.payTotal !== raw.total) return null;
	} else if (!Number.isInteger(uniqueCode) || uniqueCode < 1 || uniqueCode > 99) return null;
	if (payTotal !== total + uniqueCode) return null;
	if (!Array.isArray(raw.items) || raw.items.length === 0 || raw.items.length > 30) return null;
	const items = raw.items.map(parseItem);
	if (items.some((item) => item === null)) return null;
	return {
		id,
		outletId,
		state,
		name,
		pickupNote: typeof raw.pickupNote === 'string' ? raw.pickupNote : null,
		note: typeof raw.note === 'string' ? raw.note : null,
		total,
		uniqueCode,
		payTotal,
		items: items as WebOrderItem[],
		createdAt: Number(raw.createdAt) || 0
	};
}

function authHeaders(config: WebOrdersConfig): Record<string, string> {
	return { authorization: `Bearer ${config.token}`, accept: 'application/json' };
}

/** Invalidate only after commit. Never forward catalog fields, cart data or customer details. */
export function notifyMenuChanged(
	platform: App.Platform | undefined,
	branch: BranchId,
	fetchImpl: FetchLike = fetch
): void {
	const config = readWebOrdersConfig(platform?.env);
	const outlet = outletForBranch(branch);
	if (!config || !outlet) return;
	const send = async () => {
		const res = await fetchImpl(
			`${config.baseUrl}/api/pos/menu?outlet=${encodeURIComponent(outlet)}`,
			{
				method: 'POST',
				headers: authHeaders(config),
				// Workers only support follow/manual. Reject redirects below without forwarding the bearer.
				redirect: 'manual',
				signal: AbortSignal.timeout(2500)
			}
		);
		if (!res.ok) throw new Error('Menu notification rejected');
	};
	const task = send().catch(() => console.warn('[web-orders] notifikasi menu tertunda', branch));
	platform?.context?.waitUntil(task);
}

export interface WebOrderQueue {
	orders: WebOrder[];
	reconcile: Map<string, 'CONFIRMED' | 'PREPARING'>;
}

export async function fetchWebOrderQueue(
	config: WebOrdersConfig,
	outletId: string,
	fetchImpl: FetchLike = fetch
): Promise<WebOrderQueue> {
	let response: Response;
	try {
		response = await fetchImpl(
			`${config.baseUrl}/api/pos/orders?outlet=${encodeURIComponent(outletId)}`,
			{ headers: authHeaders(config), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
		);
	} catch (error) {
		console.warn('[web-orders] gagal menghubungi situs pesan', error);
		throw new WebOrderError(502, 'Situs pesan tidak merespons');
	}
	if (!response.ok) throw new WebOrderError(502, 'Situs pesan menolak permintaan antrean');
	const payload: unknown = await response.json().catch(() => null);
	if (!isRecord(payload) || payload.outletId !== outletId || !Array.isArray(payload.orders)) {
		throw new WebOrderError(502, 'Respons situs pesan tidak valid');
	}
	const orders = payload.orders
		.slice(0, 100)
		.map(parseWebOrder)
		.filter((order): order is WebOrder => order?.outletId === outletId);
	const reconcile: WebOrderQueue['reconcile'] = new Map();
	if (Array.isArray(payload.reconcile)) {
		for (const candidate of payload.reconcile.slice(0, 100)) {
			if (
				isRecord(candidate) &&
				candidate.outletId === outletId &&
				typeof candidate.id === 'string' &&
				WEB_ORDER_ID.test(candidate.id) &&
				(candidate.state === 'CONFIRMED' || candidate.state === 'PREPARING')
			) {
				reconcile.set(candidate.id, candidate.state);
			}
		}
	}
	for (const order of orders) reconcile.delete(order.id);
	return { orders, reconcile };
}

export async function listWebOrders(
	config: WebOrdersConfig,
	outletId: string,
	fetchImpl: FetchLike = fetch
): Promise<WebOrder[]> {
	return (await fetchWebOrderQueue(config, outletId, fetchImpl)).orders;
}

/** 'illegal' = situs pesan menolak perpindahan (sudah di status itu atau tidak boleh dari status sekarang). */
export async function setWebOrderState(
	config: WebOrdersConfig,
	outletId: string,
	id: string,
	to: WebOrderState,
	fetchImpl: FetchLike = fetch,
	queueNumber?: number | null
): Promise<'ok' | 'illegal' | 'not_found'> {
	if (!WEB_ORDER_ID.test(id)) throw new WebOrderError(400, 'Kode pesanan web tidak valid');
	let response: Response;
	try {
		response = await fetchImpl(`${config.baseUrl}/api/pos/orders/${id}/state`, {
			method: 'POST',
			headers: { ...authHeaders(config), 'content-type': 'application/json' },
			body: JSON.stringify({ outletId, to, queueNumber: queueNumber ?? undefined }),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		});
	} catch (error) {
		console.warn('[web-orders] gagal mengubah status di situs pesan', error);
		throw new WebOrderError(502, 'Situs pesan tidak merespons');
	}
	if (response.ok) return 'ok';
	if (response.status === 409) return 'illegal';
	if (response.status === 404) return 'not_found';
	throw new WebOrderError(502, 'Situs pesan menolak perubahan status');
}
