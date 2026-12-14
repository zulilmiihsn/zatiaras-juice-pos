export type PendingStatus = 'pending' | 'syncing' | 'failed';
export type PendingFailureKind = 'auth' | 'conflict' | 'network' | 'rate_limit' | 'server' | null;

export interface PendingTransaction extends Record<string, unknown> {
	schema_version: 2;
	queue_id: string;
	branch: string;
	status: PendingStatus;
	created_at: string;
	updated_at: string;
	attempt_count: number;
	next_attempt_at: number;
	last_error: string | null;
	failure_kind: PendingFailureKind;
	requires_owner_review?: boolean;
	receipt?: unknown;
	stock_policy_epoch_token?: string | null;
	stock_policy_mode_at_queue?: 'tracked' | 'ignored' | null;
	stock_policy_revision_at_queue?: number | null;
}

export interface PendingTransactionExport {
	version: 1;
	exported_at: string;
	transactions: PendingTransaction[];
}

const VALID_STATUSES = new Set<PendingStatus>(['pending', 'syncing', 'failed']);
const VALID_FAILURE_KINDS = new Set<Exclude<PendingFailureKind, null>>([
	'auth',
	'conflict',
	'network',
	'rate_limit',
	'server'
]);
const EXPORT_SECRET_KEYS = new Set([
	'authorization',
	'cookie',
	'csrf',
	'csrftoken',
	'devicetoken',
	'origindevicetoken',
	'xcsrftoken',
	'password',
	'proxyauthorization',
	'setcookie',
	'zatiarascsrf',
	'zatiarassid'
]);

function finiteNonNegative(value: unknown, fallback = 0): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function normalizePendingTransaction(
	value: unknown,
	options: { now?: number; queueId?: string; branch?: string } = {}
): PendingTransaction {
	const now = options.now ?? Date.now();
	const isoNow = new Date(now).toISOString();
	const item =
		value && typeof value === 'object' && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: { payload: value };
	const status = VALID_STATUSES.has(item.status as PendingStatus)
		? (item.status as PendingStatus)
		: 'pending';
	const failureKind = VALID_FAILURE_KINDS.has(
		item.failure_kind as Exclude<PendingFailureKind, null>
	)
		? (item.failure_kind as Exclude<PendingFailureKind, null>)
		: null;

	const explicitBranch = typeof item.branch === 'string' ? item.branch.trim().toLowerCase() : '';
	const optionBranch =
		typeof options.branch === 'string' ? options.branch.trim().toLowerCase() : '';
	const hasExplicitBranch = explicitBranch.length > 0;
	const branch: string = hasExplicitBranch ? explicitBranch : optionBranch || 'samarinda';
	const requiresOwnerReview = Boolean(
		item.requires_owner_review || (!hasExplicitBranch && !optionBranch)
	);

	return {
		...item,
		schema_version: 2,
		queue_id:
			typeof item.queue_id === 'string' && item.queue_id.length > 0
				? item.queue_id
				: options.queueId || crypto.randomUUID(),
		branch,
		status,
		created_at: typeof item.created_at === 'string' ? item.created_at : isoNow,
		updated_at: typeof item.updated_at === 'string' ? item.updated_at : isoNow,
		attempt_count: Math.floor(finiteNonNegative(item.attempt_count)),
		next_attempt_at: finiteNonNegative(item.next_attempt_at),
		last_error: typeof item.last_error === 'string' ? item.last_error.slice(0, 240) : null,
		failure_kind: failureKind,
		requires_owner_review: requiresOwnerReview
	};
}

export function isNormalizedPendingTransaction(value: unknown): value is PendingTransaction {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const item = value as Record<string, unknown>;
	return (
		typeof item.queue_id === 'string' &&
		VALID_STATUSES.has(item.status as PendingStatus) &&
		typeof item.created_at === 'string' &&
		typeof item.updated_at === 'string' &&
		Number.isFinite(Number(item.attempt_count)) &&
		Number.isFinite(Number(item.next_attempt_at)) &&
		(item.last_error === null || typeof item.last_error === 'string')
	);
}

/** Only the original cashier may replay a note. Owner review is for terminal conflicts only. */
export function pendingForOperator(
	rows: PendingTransaction[],
	user: Record<string, unknown> | undefined
): PendingTransaction[] {
	return rows.flatMap((row) => {
		if (row.sumber !== 'catat' && typeof row.queued_catat_user_id !== 'string') return [row];
		if (!user || row.branch !== user.branch || (user.role !== 'kasir' && user.role !== 'pemilik'))
			return [];
		if (typeof row.queued_catat_user_id !== 'string') return [row];
		if (row.queued_catat_user_id === user.id) return [row];
		if (
			user.role === 'pemilik' &&
			row.sumber === 'catat' &&
			row.failure_kind === 'conflict' &&
			row.status === 'failed'
		)
			return [{ ...row, requires_owner_review: true }];
		return [];
	});
}

export function hasPendingCatat(rows: PendingTransaction[], branch: string, shiftId: string) {
	return rows.some(
		(row) => row.branch === branch && row.sumber === 'catat' && row.id_sesi_toko === shiftId
	);
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

export function pendingSummary(item: PendingTransaction) {
	if (item.sumber === 'catat') {
		return {
			code: typeof item.deskripsi === 'string' ? item.deskripsi : 'Catatan kas',
			total: typeof item.nominal === 'number' ? item.nominal : null,
			payment: typeof item.metode_bayar === 'string' ? item.metode_bayar : 'tidak diketahui',
			createdAt: typeof item.waktu === 'string' ? item.waktu : item.created_at,
			direction: item.tipe === 'out' ? 'Pengeluaran' : 'Pemasukan'
		};
	}
	const summary = asRecord(item.summary);
	const request = asRecord(item.request);
	return {
		code:
			typeof summary.transaction_code === 'string'
				? summary.transaction_code
				: String(request.idempotency_key || item.queue_id).slice(0, 24),
		total: Number(summary.total_amount ?? request.cash_received ?? 0),
		payment: typeof request.metode_bayar === 'string' ? request.metode_bayar : 'tidak diketahui',
		createdAt: typeof summary.created_at === 'string' ? summary.created_at : item.created_at,
		direction: 'Total'
	};
}

/** Queue transport fields may change; the financial intent for one ID must not. */
export function samePendingCatat(a: PendingTransaction, b: PendingTransaction) {
	return [
		'id',
		'branch',
		'queued_catat_user_id',
		'id_sesi_toko',
		'waktu',
		'tipe',
		'jenis',
		'nominal',
		'deskripsi',
		'metode_bayar',
		'nama_pelanggan',
		'transaction_id'
	].every((key) => (a[key] ?? null) === (b[key] ?? null));
}

export function retryableByOperator(
	item: PendingTransaction,
	user: Record<string, unknown> | undefined
) {
	if (item.sumber !== 'catat') return true;
	if (!user || (user.role !== 'kasir' && user.role !== 'pemilik')) return false;
	return (
		user.branch === item.branch &&
		(typeof item.queued_catat_user_id !== 'string' || item.queued_catat_user_id === user.id) &&
		item.failure_kind !== 'conflict' &&
		!item.requires_owner_review
	);
}

export function getPendingDedupeKey(item: PendingTransaction): string | null {
	if (
		item.sumber === 'catat' &&
		typeof item.queued_catat_user_id === 'string' &&
		typeof item.id === 'string'
	)
		return `catat:${item.branch}:${item.queued_catat_user_id}:${item.id}`;
	if (item.type !== 'pos_transaction' || !item.request || typeof item.request !== 'object') {
		return null;
	}
	const idempotencyKey = (item.request as Record<string, unknown>).idempotency_key;
	return typeof idempotencyKey === 'string' && idempotencyKey.length > 0
		? `pos:${idempotencyKey}`
		: null;
}

export function getRetryDelayMs(attemptCount: number): number {
	const safeAttempt = Math.max(1, Math.floor(attemptCount));
	return Math.min(5 * 60_000, 1_000 * 2 ** Math.min(safeAttempt - 1, 9));
}

function pendingRetryAt(item: PendingTransaction): number {
	return item.status === 'syncing' ? Date.parse(item.updated_at) + 300_000 : item.next_attempt_at;
}

export function nextPendingSyncAt(
	items: PendingTransaction[],
	activeBranch: string
): number | null {
	const eligible = selectSyncablePendings(items, { activeBranch, force: true });
	const times = eligible.map(pendingRetryAt).filter(Number.isFinite);
	return times.length ? Math.min(...times) : null;
}

/** Retriable backoff is still waiting for sync, not a request for cashier intervention. */
export function pendingNeedsAttention(item: PendingTransaction): boolean {
	return Boolean(
		item.requires_owner_review || item.failure_kind === 'auth' || item.failure_kind === 'conflict'
	);
}

export function isPendingReady(item: PendingTransaction, now = Date.now()): boolean {
	if (item.failure_kind === 'auth' || item.failure_kind === 'conflict') return false;
	return pendingRetryAt(item) <= now;
}

/**
 * Pilih antrean yang boleh disinkronkan sekarang (murni, tanpa IO).
 * Permanen ditahan: butuh review owner, cabang beda, gagal auth/konflik.
 */
export function selectSyncablePendings(
	items: PendingTransaction[],
	options: { activeBranch: string; force?: boolean; queueIds?: ReadonlySet<string> } = {
		activeBranch: 'samarinda'
	}
): PendingTransaction[] {
	const activeBranch = options.activeBranch.trim().toLowerCase();
	return items.filter((item) => {
		if (item.requires_owner_review) return false;
		const itemBranch = typeof item.branch === 'string' ? item.branch.trim().toLowerCase() : '';
		if (itemBranch && itemBranch !== activeBranch) return false;
		if (item.sumber === 'catat' && item.failure_kind === 'conflict') return false;
		if (options.queueIds?.has(item.queue_id)) return true;
		if (item.failure_kind === 'auth' || item.failure_kind === 'conflict') return false;
		return Boolean(options.force) || isPendingReady(item);
	});
}

export function classifySyncFailure(status?: number): Exclude<PendingFailureKind, null> {
	if (status === 401 || status === 403) return 'auth';
	if (
		status === 400 ||
		status === 404 ||
		status === 409 ||
		status === 412 ||
		status === 422 ||
		status === 428
	)
		return 'conflict';
	if (status === 429) return 'rate_limit';
	if (status && status >= 500) return 'server';
	return 'network';
}

function sanitizeExportValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sanitizeExportValue);
	if (!value || typeof value !== 'object') return value;
	const sanitized: Record<string, unknown> = {};
	for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
		const normalizedKey = key.trim().toLowerCase().replaceAll('-', '').replaceAll('_', '');
		if (EXPORT_SECRET_KEYS.has(normalizedKey)) continue;
		sanitized[key] = sanitizeExportValue(nested);
	}
	return sanitized;
}

export function buildPendingTransactionExport(
	transactions: PendingTransaction[],
	now = Date.now()
): PendingTransactionExport {
	return {
		version: 1,
		exported_at: new Date(now).toISOString(),
		transactions: transactions.map(
			(transaction) => sanitizeExportValue(transaction) as PendingTransaction
		)
	};
}
