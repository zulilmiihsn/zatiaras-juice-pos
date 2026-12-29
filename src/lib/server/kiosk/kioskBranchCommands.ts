import { CASHIER_AVAILABLE_STOCK, reservedStockBalances } from './kioskInventory';
import { WEB_STOCK_CHECK, checkCoordinatorStock } from '../webOrders/stockCheck';
import { handleOwnerSaleReplacement } from './kioskDeviceSale';
import { OWNER_SALE_REPLACEMENT } from './kioskSaleResolution';
import type { DurableObjectStorage, SqlStorage } from '@cloudflare/workers-types';
import { branchContext, getD1Database } from '../branchResolver';
import { OWNER_ARCHIVE_JOB, clearTerminalArchiveJob, reserveArchiveJob } from './kioskArchiveGuard';
import { DomainError } from '../domainError';
import { isPemilikRole } from '$lib/utils/roles';
import { manageKioskStockPolicy, OWNER_KIOSK_STOCK_POLICY } from './kioskStockPolicy';
import { OWNER_KIOSK_STOCK_RECONCILIATION } from './kioskStockReconciliationClient';
import { OWNER_KIOSK_PURCHASE, recordKioskPurchase } from './kioskPurchase';
import { handleKioskCatat, KIOSK_CATAT } from './kioskCatat';
import { OWNER_KIOSK_CATALOG, handleOwnerKioskCatalogRequest } from './kioskCatalogCommand';
import {
	queueKioskStockReconciliation,
	kioskStockReconciliationResult
} from './kioskStockReconciliation';

export function isKioskBranchCommand(url: URL) {
	return (
		url.pathname === CASHIER_AVAILABLE_STOCK ||
		url.pathname === WEB_STOCK_CHECK ||
		url.pathname === KIOSK_CATAT ||
		url.pathname === OWNER_ARCHIVE_JOB ||
		url.pathname === OWNER_KIOSK_STOCK_POLICY ||
		url.pathname === OWNER_KIOSK_STOCK_RECONCILIATION ||
		url.pathname === OWNER_KIOSK_PURCHASE ||
		url.pathname === OWNER_SALE_REPLACEMENT ||
		url.pathname === OWNER_KIOSK_CATALOG
	);
}

export async function handleKioskBranchCommand(
	url: URL,
	body: Awaited<ReturnType<Request['json']>>,
	branch: ReturnType<typeof branchContext>,
	{
		storage,
		env,
		projectionAlarmAt,
		drainProjection
	}: {
		storage: Pick<DurableObjectStorage, 'get' | 'transaction'> & { sql: SqlStorage };
		env: Record<string, unknown>;
		projectionAlarmAt: (now: number) => number | undefined;
		drainProjection: () => Promise<void>;
	}
): Promise<Response> {
	// Branch-scoped routes supply the validated actor; no browser credentials reach the binding.
	const input = body.input;
	if (url.pathname === OWNER_SALE_REPLACEMENT) {
		const now = Date.now();
		return handleOwnerSaleReplacement(storage, { env }, branch, input, now, projectionAlarmAt(now));
	}
	if (url.pathname === CASHIER_AVAILABLE_STOCK)
		return Response.json(await storage.transaction(reservedStockBalances));
	if (url.pathname === WEB_STOCK_CHECK) return checkCoordinatorStock(storage, input);
	if (url.pathname === KIOSK_CATAT)
		return handleKioskCatat(
			storage,
			getD1Database(env, branch),
			branch,
			input,
			projectionAlarmAt(Date.now()),
			drainProjection
		);
	if (url.pathname === OWNER_ARCHIVE_JOB) {
		if (
			typeof input?.id !== 'string' ||
			!/^[a-f0-9-]{36}$/.test(input.id) ||
			(input.action !== 'reserve' && input.action !== 'release')
		)
			return new Response(null, { status: 400 });
		const db = getD1Database(env, branch);
		try {
			if (input.action === 'reserve') await reserveArchiveJob(storage, db, branch, input.id);
			else await clearTerminalArchiveJob(storage, db, branch, input.id);
			return Response.json({ ok: true });
		} catch (cause) {
			if (cause instanceof DomainError)
				return Response.json({ message: cause.message }, { status: cause.status });
			return Response.json({ message: 'Status arsip belum dapat diperiksa.' }, { status: 503 });
		}
	}
	if (url.pathname === OWNER_KIOSK_CATALOG) {
		return handleOwnerKioskCatalogRequest(
			storage,
			input,
			projectionAlarmAt(Date.now()),
			drainProjection
		);
	}
	if (url.pathname === OWNER_KIOSK_PURCHASE) {
		if (
			!input ||
			!input.purchase ||
			typeof input.purchase !== 'object' ||
			Array.isArray(input.purchase) ||
			!isPemilikRole(input.actor?.role) ||
			typeof input.actor.userId !== 'string' ||
			!input.actor.userId ||
			input.actor.userId.length > 128 ||
			typeof input.actor.username !== 'string' ||
			input.actor.username.length > 128
		)
			return new Response(null, { status: 400 });
		try {
			const { receipt, sequence } = await recordKioskPurchase(
				storage,
				getD1Database(env, branch),
				branch,
				input.actor,
				input.purchase,
				projectionAlarmAt(Date.now())
			);
			if (sequence !== undefined) {
				try {
					await drainProjection();
				} catch {
					// The stock movement is durable; the alarm will retry the ordered D1 batch.
				}
			}
			const ack = (await storage.get<number>('projection:ack')) ?? 0;
			return Response.json(
				{
					...receipt,
					pending_sync: sequence !== undefined && sequence > ack
				},
				{ headers: { 'cache-control': 'no-store' } }
			);
		} catch (cause) {
			if (cause instanceof DomainError)
				return Response.json({ message: cause.message }, { status: cause.status });
			return Response.json(
				{
					message: 'Hasil kulakan belum terkonfirmasi. Ulangi permintaan yang sama.'
				},
				{ status: 503 }
			);
		}
	}
	if (url.pathname === OWNER_KIOSK_STOCK_RECONCILIATION) {
		if (
			!input ||
			typeof input.jobId !== 'string' ||
			!/^[\w-]{1,128}$/.test(input.jobId) ||
			!Number.isSafeInteger(input.expectedPolicyRevision) ||
			input.expectedPolicyRevision < 1 ||
			!isPemilikRole(input.actor?.role) ||
			typeof input.actor.userId !== 'string' ||
			input.actor.userId.length === 0 ||
			input.actor.userId.length > 128 ||
			typeof input.now !== 'string' ||
			!Number.isFinite(Date.parse(input.now))
		)
			return new Response(null, { status: 400 });
		const db = getD1Database(env, branch);
		try {
			await queueKioskStockReconciliation(
				storage,
				db,
				branch,
				input,
				projectionAlarmAt(Date.now())
			);
			await drainProjection();
			return Response.json(await kioskStockReconciliationResult(storage, db, branch, input), {
				headers: { 'cache-control': 'no-store' }
			});
		} catch (cause) {
			if (cause instanceof DomainError)
				return Response.json({ message: cause.message }, { status: cause.status });
			return Response.json(
				{
					message: 'Hasil rekonsiliasi belum terkonfirmasi. Muat ulang status sebelum mencoba lagi.'
				},
				{ status: 503 }
			);
		}
	}
	if (
		input !== undefined &&
		(!input ||
			!Number.isSafeInteger(input.expectedRevision) ||
			input.expectedRevision < 0 ||
			(input.mode !== 'tracked' && input.mode !== 'ignored') ||
			!isPemilikRole(input.actor?.role) ||
			typeof input.actor?.userId !== 'string' ||
			input.actor.userId.length === 0 ||
			input.actor.userId.length > 128 ||
			typeof input.now !== 'string' ||
			!Number.isFinite(Date.parse(input.now)))
	)
		return new Response(null, { status: 400 });

	try {
		const result = await manageKioskStockPolicy(
			storage,
			getD1Database(env, branch),
			branch,
			input,
			projectionAlarmAt(Date.now())
		);
		return Response.json(result, { headers: { 'cache-control': 'no-store' } });
	} catch (cause) {
		if (cause instanceof DomainError)
			return Response.json({ message: cause.message }, { status: cause.status });
		throw cause;
	}
}
