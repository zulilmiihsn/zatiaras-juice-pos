import type { DurableObjectStorage } from '@cloudflare/workers-types';
import type { CoordinatedSaleRecord } from '../checkout/coordinatedSale';
import {
	productionItemName,
	type ProductionPage,
	type ProductionOrder
} from '../../utils/productionOrders';
import { publishBranchEvent } from '../realtimePublisher';
import { branchContext, normalizeBranch } from '../branchResolver';
import { kioskPilotEnvironment } from './kioskLoginPolicy';
import type { ProjectionTransaction } from './kioskProjectionQueue';

type Entry = { kind: string; recordKey: string; prepared?: { by: string; at: string } };
type Store = Pick<DurableObjectStorage, 'transaction'>;
const pageSize = 50;

// Only unacknowledged events are visible. Never enumerate the historical sale:request:* records.
export async function readProductionPage(
	tx: ProjectionTransaction,
	before?: number
): Promise<ProductionPage> {
	const ack = (await tx.get<number>('projection:ack')) ?? 0;
	const tail = (await tx.get<number>('projection:tail')) ?? 0;
	const end = before ? Math.min(tail, before - 1) : tail;
	const start = Math.max(ack + 1, end - pageSize + 1);
	const orders: ProductionOrder[] = [];
	for (let sequence = start; sequence <= end; sequence++) {
		const event = await tx.get<Entry>('projection:event:' + sequence);
		if (!event) throw new Error('Urutan produksi tidak lengkap.');
		if (event.kind !== 'sale-recorded' || event.recordKey.startsWith('sale:request:web:')) continue;
		const sale = await tx.get<CoordinatedSaleRecord>(event.recordKey);
		if (!sale || !sale.receipt.committed_at) throw new Error('Struk pesanan belum tersedia.');
		orders.push({
			key: 'kiosk:' + sale.request.id,
			sequence,
			number: sale.orderNumber,
			customer: sale.request.customerName ?? null,
			time: sale.receipt.committed_at,
			completed: event.prepared?.at ?? null,
			// Receipt and request retain line order. Product IDs alone cannot distinguish two sizes.
			items: sale.receipt.items.map(({ nama, jumlah, gula, es, catatan, tambahan }, index) => ({
				nama: productionItemName(nama, sale.request.items[index]?.porsi),
				jumlah,
				gula,
				es,
				catatan,
				tambahan: tambahan.map(({ nama }) => ({ nama }))
			}))
		});
	}
	return { orders, before: start > ack + 1 ? start : null };
}

export async function finishProduction(
	tx: ProjectionTransaction,
	id: string,
	actor: string,
	now: string,
	hint?: number
) {
	const key = 'sale:request:' + id;
	const sale = await tx.get<CoordinatedSaleRecord>(key);
	if (!sale || sale.request.id !== id) return { state: 'missing' } as const;
	const sequence = sale.projectionSequence ?? hint;
	if (!sequence || sequence <= ((await tx.get<number>('projection:ack')) ?? 0))
		return { state: 'projected', owner: sale.userId } as const;
	const eventKey = 'projection:event:' + sequence;
	const event = await tx.get<Entry>(eventKey);
	if (!event || event.kind !== 'sale-recorded' || event.recordKey !== key)
		return { state: 'missing' } as const;
	const prepared = event.prepared ?? { by: actor, at: now };
	if (!event.prepared) await tx.put(eventKey, { ...event, prepared });
	return { state: 'prepared', prepared, replay: !!event.prepared } as const;
}

export async function productionRequest(
	storage: Store,
	env: App.Platform['env'],
	body: Record<string, unknown>
) {
	const branch = branchContext(normalizeBranch(body.branch));
	if (
		!kioskPilotEnvironment(env, branch) ||
		(env.BRANCH_ACCOUNT_MODE === 'backend' && env.BRANCH_ACCOUNT_IDENTITY !== branch)
	)
		return new Response(null, { status: 403 });
	const before = Number(body.before);
	if (body.action === 'list')
		return Response.json(
			await storage.transaction((tx) =>
				readProductionPage(tx, Number.isSafeInteger(before) && before > 0 ? before : undefined)
			)
		);
	const { id, actor } = body;
	if (body.action !== 'finish' || typeof id !== 'string' || typeof actor !== 'string' || !actor)
		return new Response(null, { status: 400 });
	const hint = Number(body.sequence);
	const result = await storage.transaction((tx) =>
		finishProduction(
			tx,
			id,
			actor,
			new Date().toISOString(),
			Number.isSafeInteger(hint) && hint > 0 ? hint : undefined
		)
	);
	if (result.state === 'prepared' && !result.replay)
		await publishBranchEvent(env, branch, 'kiosk_production', 'update');
	return Response.json(result);
}
