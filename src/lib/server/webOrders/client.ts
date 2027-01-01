import { KIOSK_MAX_ADD_ONS, KIOSK_MAX_LINES, KIOSK_MAX_QUANTITY } from '$lib/utils/kioskSaleInput';
import { outletForBranch, type BranchId } from '../branchResolver';
import {
	WebOrderError,
	type FetchLike,
	type WebOrder,
	type WebOrderAddOn,
	type WebOrderItem,
	type WebOrderState,
	type WebSaleReceipt,
	type WebOrdersConfig
} from './types';

export const REQUEST_TIMEOUT_MS = 4000;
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
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCatalogId(value: unknown): value is string {
	return typeof value === 'string' && !!value && value === value.trim() && value.length <= 128;
}

export function parseWebAddOns(raw: unknown): WebOrderAddOn[] | null {
	if (raw === undefined) return [];
	if (!Array.isArray(raw) || raw.length > KIOSK_MAX_ADD_ONS) return null;
	const selected: WebOrderAddOn[] = [];
	for (const entry of raw) {
		if (!isRecord(entry) || Object.keys(entry).length !== 3) return null;
		const { id, name, price } = entry;
		if (
			!isCatalogId(id) ||
			selected.some((item) => item.id === id) ||
			typeof name !== 'string' ||
			!name.trim() ||
			typeof price !== 'number' ||
			!Number.isSafeInteger(price) ||
			price < 0
		)
			return null;
		selected.push({ id, name, price });
	}
	return selected;
}

function parseItem(raw: unknown): WebOrderItem | null {
	if (!isRecord(raw)) return null;
	const { menuItemId, posProductId, qty, unitPrice, note, size, sweet, ice } = raw;
	if (typeof menuItemId !== 'string' || !menuItemId.trim()) return null;
	if (raw.name !== undefined && (typeof raw.name !== 'string' || !raw.name.trim())) return null;
	if (posProductId !== undefined && !isCatalogId(posProductId)) return null;
	if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1 || qty > KIOSK_MAX_QUANTITY)
		return null;
	if (typeof unitPrice !== 'number' || !Number.isSafeInteger(unitPrice) || unitPrice <= 0)
		return null;
	if (note !== undefined && (typeof note !== 'string' || note.length > 120)) return null;
	if (size !== undefined && size !== 'REG' && size !== 'JUMBO') return null;
	const isLevel = (value: unknown) =>
		value === undefined || value === 'NORMAL' || value === 'LESS' || value === 'NONE';
	if (!isLevel(sweet) || !isLevel(ice)) return null;
	const addOns = parseWebAddOns(raw.addOns);
	if (!addOns) return null;
	return {
		menuItemId,
		...(posProductId === undefined ? {} : { posProductId }),
		...(addOns.length ? { addOns } : {}),
		...(note?.trim() ? { note: note.trim() } : {}),
		name: raw.name,
		qty,
		unitPrice,
		size,
		sweet,
		ice
	};
}

/** Satu pesanan dari API web. Bentuk yang tidak sah dibuang, bukan ditebak. */
export function parseWebOrder(raw: unknown): WebOrder | null {
	if (!isRecord(raw)) return null;
	const { id, outletId, state, name, channel } = raw;
	if (typeof id !== 'string' || !WEB_ORDER_ID.test(id)) return null;
	if (typeof outletId !== 'string' || typeof name !== 'string') {
		return null;
	}
	if (state !== 'AWAITING_CASHIER' && state !== 'PAID' && state !== 'PENDING_APPROVAL') return null;
	if (channel !== undefined && channel !== 'KIOSK') return null;
	if (channel === 'KIOSK' && (state !== 'AWAITING_CASHIER' || raw.group !== undefined)) return null;
	const expiresAt = raw.expiresAt;
	if (
		expiresAt !== undefined &&
		(typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0)
	)
		return null;
	let group: WebOrder['group'];
	if (raw.group != null || state === 'PENDING_APPROVAL') {
		if (!isRecord(raw.group)) return null;
		const { whatsapp, pickupAt } = raw.group;
		if (
			typeof whatsapp !== 'string' ||
			!/^\+?[1-9]\d{7,14}$/.test(whatsapp) ||
			typeof pickupAt !== 'number' ||
			!Number.isSafeInteger(pickupAt) ||
			pickupAt <= 0 ||
			!Number.isFinite(new Date(pickupAt).getTime())
		)
			return null;
		group = { whatsapp, pickupAt, ...(raw.group.retryPayment === true && { retryPayment: true }) };
	}
	const { total, uniqueCode, payTotal } = raw;
	if (typeof total !== 'number' || !Number.isSafeInteger(total) || total <= 0) return null;
	if (typeof uniqueCode !== 'number' || !Number.isSafeInteger(payTotal)) return null;
	if (channel === 'KIOSK' || state === 'PAID' || state === 'PENDING_APPROVAL') {
		if (uniqueCode !== 0 || payTotal !== total) return null;
	} else if (!Number.isInteger(uniqueCode) || uniqueCode < 1 || uniqueCode > 99) return null;
	if (payTotal !== total + uniqueCode) return null;
	if (
		!Array.isArray(raw.items) ||
		raw.items.length === 0 ||
		raw.items.length > (group ? KIOSK_MAX_LINES : 30)
	)
		return null;
	const items: WebOrderItem[] = [];
	for (const rawItem of raw.items) {
		const item = parseItem(rawItem);
		if (!item || ((group || channel === 'KIOSK') && !item.posProductId)) return null;
		items.push(item);
	}
	return {
		id,
		outletId,
		state,
		...(channel && { channel }),
		...(state === 'AWAITING_CASHIER' && typeof expiresAt === 'number' && { expiresAt }),
		...(group && { group }),
		...(!group && !channel && typeof raw.whatsapp === 'string' && /^628\d{7,12}$/.test(raw.whatsapp)
			? { whatsapp: raw.whatsapp }
			: {}),
		name,
		pickupNote: typeof raw.pickupNote === 'string' ? raw.pickupNote : null,
		note: typeof raw.note === 'string' ? raw.note : null,
		total,
		uniqueCode,
		payTotal,
		items,
		createdAt: Number(raw.createdAt) || 0
	};
}

export function authHeaders(config: WebOrdersConfig): Record<string, string> {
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
	contacts: Record<string, string>;
	orders: WebOrder[];
	reconcile: Map<string, 'CONFIRMED' | 'PREPARING' | 'EXPIRED'>;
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
				(candidate.state === 'CONFIRMED' ||
					candidate.state === 'PREPARING' ||
					candidate.state === 'EXPIRED')
			) {
				reconcile.set(candidate.id, candidate.state);
			}
		}
	}
	for (const order of orders) reconcile.delete(order.id);
	const contacts: Record<string, string> = {};
	if (Array.isArray(payload.contacts)) {
		for (const row of payload.contacts.slice(0, 100)) {
			if (
				isRecord(row) &&
				row.outletId === outletId &&
				typeof row.id === 'string' &&
				WEB_ORDER_ID.test(row.id) &&
				typeof row.whatsapp === 'string' &&
				/^628\d{7,12}$/.test(row.whatsapp)
			) {
				contacts[row.id] = row.whatsapp;
			}
		}
	}
	return { orders, reconcile, contacts };
}

export async function listWebOrders(
	config: WebOrdersConfig,
	outletId: string,
	fetchImpl: FetchLike = fetch
): Promise<WebOrder[]> {
	return (await fetchWebOrderQueue(config, outletId, fetchImpl)).orders;
}

/**
 * 'illegal' = situs pesan menolak perpindahan (sudah di status itu atau tidak boleh dari status sekarang).
 * 'closed' = pesanan (mis. KIOSK_QRIS) sudah kedaluwarsa atau dibatalkan (HTTP 410).
 */
export async function setWebOrderState(
	config: WebOrdersConfig,
	outletId: string,
	id: string,
	to: WebOrderState,
	fetchImpl: FetchLike = fetch,
	queueNumber?: number | null,
	sale?: WebSaleReceipt
): Promise<'ok' | 'illegal' | 'not_found' | 'closed'> {
	if (!WEB_ORDER_ID.test(id)) throw new WebOrderError(400, 'Kode pesanan web tidak valid');
	let response: Response;
	try {
		response = await fetchImpl(`${config.baseUrl}/api/pos/orders/${id}/state`, {
			method: 'POST',
			headers: { ...authHeaders(config), 'content-type': 'application/json' },
			body: JSON.stringify({ outletId, to, queueNumber: queueNumber ?? undefined, sale }),
			redirect: 'manual',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		});
	} catch (error) {
		console.warn('[web-orders] gagal mengubah status di situs pesan', error);
		throw new WebOrderError(502, 'Situs pesan tidak merespons');
	}
	if (response.ok) return 'ok';
	if (response.status === 409) return 'illegal';
	if (response.status === 410) return 'closed';
	if (response.status === 404) return 'not_found';
	throw new WebOrderError(502, 'Situs pesan menolak perubahan status');
}
