import { readKioskOfflineSession } from '$lib/auth/kioskOfflineSession';
import { readKioskSales, type KioskSaleScope } from './kioskSaleOutbox';
import { coordinatorCard, kioskLocalCards, type ProductionPage } from '$lib/utils/productionOrders';
import type { StatusIntent } from '$lib/utils/orderQueueLocal';
import type { UiOrder } from '$lib/utils/orderQueueCards';
import { getOfflineSessionRevision } from '$lib/auth/offlineSession';
import { KioskSessionExpired } from './kioskPosSession';

export const productionEvents = [
	'kiosk-outbox-changed',
	'kiosk-sale-delivered',
	'kiosk-review-changed'
];
export function deviceProductionUrl(scope: KioskSaleScope, before?: number | null) {
	const params = new URLSearchParams({ production: '1', branch: scope.branch, user: scope.userId });
	if (before) params.set('before', String(before));
	return '/api/pos/kiosk?' + params;
}
export function deviceProductionPage(scope: KioskSaleScope, before?: number | null) {
	return readProduction(deviceProductionUrl(scope, before), true);
}

export function webProductionPage(branch: string, before?: number | null) {
	const params = new URLSearchParams({ production: 'only', branch });
	if (before) params.set('before', String(before));
	return readProduction('/api/antrean?' + params);
}

async function readProduction(url: string, cashierSession = false): Promise<ProductionPage> {
	const response = await fetch(url, {
		credentials: 'include',
		cache: 'no-store',
		signal: AbortSignal.timeout(6000)
	});
	if (cashierSession && (response.status === 401 || response.status === 403))
		throw new KioskSessionExpired();
	if (!response.ok) throw new Error('Antrean koordinator belum tersedia.');
	const payload = (await response.json()) as { ok: boolean; data: ProductionPage };
	if (payload?.ok !== true || !Array.isArray(payload.data?.orders))
		throw new Error('Respons produksi tidak valid.');
	return payload.data;
}

export function forgetProduction() {
	latest = undefined;
}

function scopeId(scope: KioskSaleScope) {
	return JSON.stringify([getOfflineSessionRevision(), scope.branch, scope.userId]);
}
let latest: { identity: string; cards: UiOrder[] } | undefined;
export function rememberProduction(scope: KioskSaleScope, page: ProductionPage, append = false) {
	const identity = scopeId(scope);
	const all = new Map(
		(append && latest?.identity === identity ? latest.cards : []).map((card) => [
			card.idempotency_key,
			card
		])
	);
	for (const order of page.orders) all.set(order.key, coordinatorCard(order));
	latest = { identity, cards: [...all.values()] };
}

export async function productionOverlay(
	scope: KioskSaleScope,
	intents: StatusIntent[],
	remote?: UiOrder[]
) {
	const rows = await readKioskSales(scope);
	const kiosk = readKioskOfflineSession();
	const products =
		kiosk?.branch === scope.branch && kiosk.userId === scope.userId ? kiosk.products : [];
	const reviewed = new Set(
		rows.filter((row) => row.review != null).map((row) => 'kiosk:' + row.sale.id)
	);
	const orders = remote ?? (latest?.identity === scopeId(scope) ? latest.cards : []);
	const byKey = new Map(orders.map((card) => [card.idempotency_key, card]));
	for (const card of kioskLocalCards(rows, products))
		if (!byKey.has(card.idempotency_key)) byKey.set(card.idempotency_key, card);
	return {
		cards: [...byKey.values()],
		intents: intents.filter(
			(intent) =>
				!intent.card?.production ||
				(intent.userId === scope.userId && !reviewed.has(intent.idempotency_key))
		)
	};
}
