import type { D1Database } from '@cloudflare/workers-types';
import { validateCheckoutPayload } from '$lib/utils/validation';
import { type BranchContext } from '../branchResolver';
import type { DomainErrorOptions, ErrorCode } from '../domainError';
import { consumePosRateLimit } from './posRateLimit';
import { type StockPolicyMode } from '../stock/stockPolicy';
import type { CheckoutCapabilities, CheckoutSession, PosTransactionInput } from './types';
import { CheckoutUseCaseError, CHECKOUT_MAX_PER_WINDOW, CHECKOUT_WINDOW_MS } from './utils';
import { getCheckoutCapabilities } from './dataLoader';

export interface CheckoutInput {
	/** Trusted web order deadline, never read from the cashier's checkout payload. */
	webOrderExpiresAt?: number;
	db: D1Database;
	branch: BranchContext;
	session: CheckoutSession;
	platform: App.Platform | undefined;
	rawBody: unknown;
	kioskProjection?: {
		orderNumber: number;
		orderDate: string;
		inventoryMode?: StockPolicyMode;
		expectedAmount: number;
		expectedQty: number;
	};
}

export function fail(
	status: number,
	message: string,
	optionsOrCode?: ErrorCode | DomainErrorOptions
): never {
	throw new CheckoutUseCaseError(status, message, optionsOrCode);
}

/** Skema nomor antrean wajib ada, dan satu kasir dibatasi jumlah checkout per jendela waktu. */
export async function assertCheckoutAvailable(
	db: D1Database,
	branch: BranchContext,
	session: CheckoutSession,
	platform: App.Platform | undefined
): Promise<CheckoutCapabilities> {
	const capabilities = await getCheckoutCapabilities(db, branch);
	if (!capabilities.idempotencyAvailable) {
		fail(503, 'Skema idempotency checkout belum tersedia. Periksa migrasi cabang.');
	}
	if (!capabilities.nomorHarianAvailable) {
		fail(
			503,
			'Skema nomor antrean belum tersedia di cabang ini. Minta pemilik menerapkan migrasi 0036.'
		);
	}

	const limit = await consumePosRateLimit(
		db,
		branch,
		`checkout:${session.userId}`,
		CHECKOUT_MAX_PER_WINDOW,
		CHECKOUT_WINDOW_MS,
		platform
	);
	if (!limit.available) fail(503, 'Checkout sementara tidak tersedia. Coba lagi beberapa saat.');
	if (!limit.allowed) {
		fail(429, `Terlalu banyak transaksi. Coba lagi ${limit.retryAfterSeconds} detik lagi`, {
			code: 'RATE_LIMITED',
			retryAfterSeconds: limit.retryAfterSeconds
		});
	}
	return capabilities;
}

export function parseCheckoutBody(rawBody: unknown): {
	body: PosTransactionInput;
	mode: 'online' | 'offline_replay';
} {
	if (!rawBody) fail(400, 'Item transaksi kosong');
	const validation = validateCheckoutPayload(rawBody);
	if (!validation.success) {
		fail(400, validation.error || 'Payload transaksi tidak valid');
	}
	const body = rawBody as PosTransactionInput;
	const rawMode = body.mode;
	if (
		rawMode !== undefined &&
		rawMode !== null &&
		rawMode !== 'online' &&
		rawMode !== 'offline_replay'
	) {
		fail(400, 'Mode transaksi POS tidak valid (harus online atau offline_replay)');
	}
	return { body, mode: rawMode || 'online' };
}

export async function hasVoidMarker(
	db: D1Database,
	branch: BranchContext,
	idempotencyKey: string
): Promise<boolean> {
	const marker = await db
		.prepare(
			`SELECT transaction_id FROM pos_void_markers WHERE cabang_id = ? AND idempotency_key = ? LIMIT 1`
		)
		.bind(branch, idempotencyKey)
		.first();
	return Boolean(marker);
}
