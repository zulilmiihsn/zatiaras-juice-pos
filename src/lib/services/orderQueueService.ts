import { parseApiError } from '$lib/utils/errorHandling';
import type { ProductionPage } from '$lib/utils/productionOrders';
import type { OrderQueuePage, PreparationState } from '$lib/server/orderQueue/types';

async function readError(response: Response, fallback: string): Promise<Error> {
	return new Error(await parseApiError(response, fallback));
}

export async function fetchPendingOrderCount(scope?: { branch: string; userId: string }) {
	// Server lama mengabaikan count_only. Batasi responsnya satu kartu selama transisi.
	const params = new URLSearchParams({ state: 'pending', limit: '1', count_only: '1' });
	if (scope) {
		params.set('production', '1');
		params.set('branch', scope.branch);
		params.set('user', scope.userId);
	}
	const response = await fetch('/api/antrean?' + params, {
		credentials: 'include',
		cache: 'no-store'
	});
	if (!response.ok) throw await readError(response, 'Gagal memuat jumlah Antrean');
	const payload = await response.json();
	const count = payload?.data?.pending_count;
	const production = payload?.data?.production_pending;
	if (
		payload?.ok !== true ||
		!Number.isSafeInteger(count) ||
		count < 0 ||
		(scope && typeof production !== 'boolean')
	) {
		throw new Error('Jumlah Antrean tidak valid');
	}
	return { count: Number(count), production: production === true };
}

export async function fetchOrderQueue(
	state: PreparationState = 'pending',
	options: { cursor?: string | null; limit?: number } = {}
): Promise<OrderQueuePage & { production?: ProductionPage | null }> {
	const params = new URLSearchParams({ state, production: '1' });
	if (options.cursor) params.set('cursor', options.cursor);
	if (options.limit) params.set('limit', String(options.limit));
	const response = await fetch(`/api/antrean?${params.toString()}`, {
		credentials: 'include'
	});
	if (!response.ok) throw await readError(response, 'Gagal memuat Antrean');
	const payload = (await response.json()) as { ok: boolean; data: OrderQueuePage };
	if (!payload.ok || !payload.data || !Array.isArray(payload.data.items)) {
		throw new Error('Respons Antrean tidak valid');
	}
	return payload.data;
}
