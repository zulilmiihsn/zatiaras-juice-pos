import { fetchWithCsrfRetry } from '$lib/utils/csrf';
import { parseApiError } from '$lib/utils/errorHandling';

export interface WebItem {
	menuItemId: string;
	name?: string;
	qty: number;
	size?: 'REG' | 'JUMBO';
	sweet?: string;
	ice?: string;
	addOns?: { id: string; name: string; price: number }[];
	note?: string;
}

export interface WebOrder {
	whatsapp?: string;
	id: string;
	state: 'AWAITING_CASHIER' | 'PAID' | 'PENDING_APPROVAL';
	channel?: 'KIOSK';
	group?: { whatsapp: string; pickupAt: number; retryPayment?: boolean };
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
	contacts?: Record<string, string>;
	enabled: boolean;
	unavailable: boolean;
	orders: WebOrder[];
}

export type WebOrderAction = 'terima' | 'tolak' | 'APPROVED' | 'REJECTED';

export async function fetchWebOrders(signal?: AbortSignal): Promise<WebOrdersPayload | null> {
	const response = await fetch('/api/antrean/web', { cache: 'no-store', signal });
	if (!response.ok) return null;
	const body = (await response.json()) as { data: WebOrdersPayload };
	return body.data;
}

export async function actOnWebOrder(
	orderId: string,
	action: WebOrderAction,
	verifiedKioskPayTotal?: number
): Promise<{ ok: true; webSynced?: boolean } | { ok: false; message: string }> {
	const review = action === 'APPROVED' || action === 'REJECTED';
	const body = review
		? { to: action }
		: verifiedKioskPayTotal === undefined
			? undefined
			: { verifiedKioskPayTotal };
	const response = await fetchWithCsrfRetry(
		`/api/antrean/web/${orderId}/${review ? 'tinjau' : action}`,
		{
			method: 'POST',
			...(body && {
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			})
		}
	);
	if (!response.ok) {
		const message = await parseApiError(response, 'Gagal memproses pesanan web');
		return { ok: false, message };
	}
	if (action === 'terima' && verifiedKioskPayTotal !== undefined) {
		const result = (await response.json()) as { data?: { webSynced?: boolean } };
		return { ok: true, webSynced: result.data?.webSynced };
	}
	return { ok: true };
}
