import { fetchWithCsrfRetry } from '$lib/utils/csrf';
import { parseApiError } from '$lib/utils/errorHandling';

export interface WebItem {
	menuItemId: string;
	name?: string;
	qty: number;
	size?: 'REG' | 'JUMBO';
	sweet?: string;
	ice?: string;
}

export interface WebOrder {
	id: string;
	state: 'AWAITING_CASHIER' | 'PAID';
	name: string;
	pickupNote: string | null;
	note: string | null;
	total: number;
	uniqueCode: number;
	payTotal: number;
	items: WebItem[];
	createdAt: number;
}

export interface WebOrdersPayload {
	enabled: boolean;
	unavailable: boolean;
	orders: WebOrder[];
}

export async function fetchWebOrders(signal?: AbortSignal): Promise<WebOrdersPayload | null> {
	const response = await fetch('/api/antrean/web', { cache: 'no-store', signal });
	if (!response.ok) return null;
	const body = (await response.json()) as { data: WebOrdersPayload };
	return body.data;
}

export async function actOnWebOrder(
	orderId: string,
	action: 'terima' | 'tolak'
): Promise<{ ok: true } | { ok: false; message: string }> {
	const response = await fetchWithCsrfRetry(`/api/antrean/web/${orderId}/${action}`, {
		method: 'POST'
	});
	if (!response.ok) {
		const message = await parseApiError(response, 'Gagal memproses pesanan web');
		return { ok: false, message };
	}
	return { ok: true };
}
