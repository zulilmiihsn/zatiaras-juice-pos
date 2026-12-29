import type { DurableObjectStorage } from '@cloudflare/workers-types';
import { isPosCatalogSnapshot } from '$lib/types/posCatalog';
import { KIOSK_MAX_LINES } from '$lib/utils/kioskSaleInput';
import { getD1Database, type BranchContext } from '../branchResolver';
import {
	recordCoordinatedSale,
	replayCoordinatedDeviceSale,
	resolveCoordinatedDeviceLines
} from '../checkout/coordinatedSale';
import { CheckoutDomainError, normalizePaymentMethod } from '../checkout/utils';
import { DomainError } from '../domainError';
import { publishBranchEvent } from '../realtimePublisher';
import { KIOSK_CATALOG_KEY, readKioskCatalog } from './kioskCatalog';
import {
	lookupSaleResolution,
	parseReplacement,
	rememberRejectedSale,
	type Replacement
} from './kioskSaleResolution';

type Journal = Pick<DurableObjectStorage, 'get' | 'transaction'>;

async function bookSale(
	storage: Journal,
	platform: App.Platform,
	branch: BranchContext,
	userId: string,
	body: Record<string, unknown>,
	now: number,
	alarmAt?: number,
	replacement?: Replacement
) {
	const selection: unknown[] = Array.isArray(body.lines) ? body.lines : [body];
	if (!selection.length || selection.length > KIOSK_MAX_LINES)
		throw new CheckoutDomainError(400, 'Jumlah baris pesanan tidak valid');
	if (!replacement) {
		const proof = await lookupSaleResolution(storage, branch, userId, body);
		if (proof) return proof;
		const replay = await replayCoordinatedDeviceSale(storage, userId, body, selection);
		if (replay) return replay;
	}
	const snapshot = await storage.get(KIOSK_CATALOG_KEY);
	const products = readKioskCatalog(snapshot, branch, now);
	const { items, total } = resolveCoordinatedDeviceLines(selection, products);
	const payment = normalizePaymentMethod(body.payment);
	const cash = payment === 'non-tunai' ? total : body.cash;
	const result = await recordCoordinatedSale(
		storage,
		platform,
		branch,
		userId,
		{ id: body.id, shiftId: body.shiftId, payment, cash, customerName: body.customerName, items },
		now,
		isPosCatalogSnapshot(snapshot) ? snapshot.stock_policy?.epoch_token : undefined,
		alarmAt,
		'device',
		body.prepared === true,
		{ body, replacement }
	);
	if (result.status === 'recorded')
		await publishBranchEvent(platform.env, branch, 'kiosk_production', 'insert', {}, 500);
	return result;
}

export async function handleDeviceSale(
	storage: Journal,
	platform: App.Platform,
	branch: BranchContext,
	userId: string,
	body: Record<string, unknown>,
	now: number,
	alarmAt?: number
) {
	try {
		return { ok: true, ...(await bookSale(storage, platform, branch, userId, body, now, alarmAt)) };
	} catch (error) {
		if (!(error instanceof CheckoutDomainError)) throw error;
		if (error.status < 500)
			await rememberRejectedSale(storage, branch, userId, body, error.message);
		return { ok: true, status: 'rejected', message: error.message };
	}
}

export async function handleOwnerSaleReplacement(
	storage: Journal,
	platform: App.Platform,
	branch: BranchContext,
	input: unknown,
	now: number,
	alarmAt?: number
) {
	const unavailable = 'Koreksi belum terkonfirmasi. Ulangi permintaan yang sama.';
	try {
		const command = parseReplacement(branch, input);
		const { cashierId, sale, corrected } = command;
		const proof = () => lookupSaleResolution(storage, branch, cashierId, sale, command);
		const prior = await proof();
		if (prior) return Response.json(prior);
		try {
			// A historical D1 sale may predate the current journal. Fail closed on missing D1.
			const existing = await getD1Database(platform.env, branch)
				.prepare('SELECT 1 FROM buku_kas WHERE cabang_id=? AND idempotency_key IN (?, ?) LIMIT 1')
				.bind(branch, 'kiosk:' + sale.id, 'kiosk:' + corrected.id)
				.first();
			if (existing)
				throw new DomainError(409, 'Transaksi asal atau pengganti sudah tercatat di pusat.');
			await bookSale(storage, platform, branch, cashierId, corrected, now, alarmAt, command);
		} catch (cause) {
			// A concurrent identical correction may have won after our first read.
			const concurrent = await proof();
			if (concurrent) return Response.json(concurrent);
			throw cause;
		}
		const confirmed = await proof();
		if (!confirmed) throw new DomainError(503, unavailable);
		return Response.json(confirmed);
	} catch (cause) {
		if (cause instanceof DomainError)
			return Response.json({ message: cause.message }, { status: cause.status });
		return Response.json({ message: unavailable }, { status: 503 });
	}
}
