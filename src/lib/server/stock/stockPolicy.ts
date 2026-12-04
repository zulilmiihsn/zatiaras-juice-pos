import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from '$lib/server/branchResolver';
import { DomainError } from '$lib/server/domainError';

export type StockPolicyMode = 'tracked' | 'ignored';

export type StockPolicy = {
	mode: StockPolicyMode;
	revision: number;
	disabled_at: string | null;
	reconciled_at: string | null;
	updated_at: string | null;
};

type StockPolicyRow = StockPolicy & {
	cabang_id: string;
	updated_by: string;
	updated_by_role: string;
	reconciliation_job_id: string | null;
};

export type StockPolicyActor = {
	userId: string;
	role: string;
};

export type StockPolicyWrite = {
	expectedRevision: number;
	mode: StockPolicyMode;
	actor: StockPolicyActor;
	now: string;
};

export class StockPolicyConflictError extends DomainError {
	constructor(message: string) {
		super(409, message);
		this.name = 'StockPolicyConflictError';
	}
}

const DEFAULT_POLICY: StockPolicy = {
	mode: 'tracked',
	revision: 0,
	disabled_at: null,
	reconciled_at: null,
	updated_at: null
};

function nullableString(value: unknown): value is string | null {
	return value === null || typeof value === 'string';
}

function isValidRow(row: StockPolicyRow | null, branch: BranchContext): row is StockPolicyRow {
	return Boolean(
		row &&
		row.cabang_id === branch &&
		(row.mode === 'tracked' || row.mode === 'ignored') &&
		Number.isInteger(row.revision) &&
		row.revision >= 1 &&
		nullableString(row.disabled_at) &&
		nullableString(row.reconciled_at) &&
		typeof row.updated_at === 'string' &&
		row.updated_at.length > 0 &&
		typeof row.updated_by === 'string' &&
		row.updated_by.length > 0 &&
		typeof row.updated_by_role === 'string' &&
		row.updated_by_role.length > 0 &&
		nullableString(row.reconciliation_job_id) &&
		(row.mode !== 'ignored' || row.disabled_at !== null) &&
		(row.reconciliation_job_id === null || row.reconciled_at !== null)
	);
}

async function loadRow(db: D1Database, branch: BranchContext): Promise<StockPolicyRow | null> {
	return db
		.prepare(
			`SELECT cabang_id, mode, revision, disabled_at, reconciled_at, updated_at,
				updated_by, updated_by_role, reconciliation_job_id
			 FROM stock_policy WHERE cabang_id = ? LIMIT 1`
		)
		.bind(branch)
		.first<StockPolicyRow>();
}

function publicPolicy(row: StockPolicyRow): StockPolicy {
	return {
		mode: row.mode,
		revision: row.revision,
		disabled_at: row.disabled_at,
		reconciled_at: row.reconciled_at,
		updated_at: row.updated_at
	};
}

export async function loadStockPolicy(db: D1Database, branch: BranchContext): Promise<StockPolicy> {
	const row = await loadRow(db, branch);
	if (!row) return { ...DEFAULT_POLICY };
	if (!isValidRow(row, branch)) {
		console.error('[stock-policy] Invalid policy row; using tracked@0 fallback', { branch });
		return { ...DEFAULT_POLICY };
	}
	return publicPolicy(row);
}

export async function readStockPolicyForWrite(db: D1Database, branch: BranchContext) {
	const row = await loadRow(db, branch);
	if (row && !isValidRow(row, branch)) {
		throw new StockPolicyConflictError(
			'Konfigurasi stok tidak valid. Hubungi operator sebelum mengubah pengaturan.'
		);
	}
	return row ? publicPolicy(row) : { ...DEFAULT_POLICY };
}

export function planStockPolicyChange(current: StockPolicy, input: StockPolicyWrite): StockPolicy {
	if (input.expectedRevision !== current.revision) {
		throw new StockPolicyConflictError(
			'Pengaturan stok berubah di perangkat lain. Muat ulang lalu coba lagi.'
		);
	}
	if (input.mode === current.mode) return current;
	if (current.mode === 'ignored' && input.mode === 'tracked') {
		throw new StockPolicyConflictError(
			'Aktivasi monitoring stok memerlukan rekonsiliasi fisik terlebih dahulu.'
		);
	}
	return {
		mode: 'ignored',
		revision: current.revision + 1,
		disabled_at: input.now,
		reconciled_at: current.reconciled_at,
		updated_at: input.now
	};
}

export function stockPolicyDisableStatement(
	db: D1Database,
	branch: BranchContext,
	input: StockPolicyWrite
) {
	if (input.expectedRevision > 0) {
		return db
			.prepare(
				`UPDATE stock_policy
			 SET mode = 'ignored', revision = revision + 1, disabled_at = ?, updated_at = ?, updated_by = ?,
				 updated_by_role = ?, reconciliation_job_id = NULL
			 WHERE cabang_id = ? AND revision = ? AND mode = 'tracked'`
			)
			.bind(
				input.now,
				input.now,
				input.actor.userId,
				input.actor.role,
				branch,
				input.expectedRevision
			);
	}
	return db
		.prepare(
			`INSERT INTO stock_policy (
			cabang_id, mode, revision, disabled_at, reconciled_at, updated_at,
			updated_by, updated_by_role, reconciliation_job_id
		 ) VALUES (?, 'ignored', 1, ?, NULL, ?, ?, ?, NULL)
		 ON CONFLICT(cabang_id) DO NOTHING`
		)
		.bind(branch, input.now, input.now, input.actor.userId, input.actor.role);
}

export async function writeStockPolicy(
	db: D1Database,
	branch: BranchContext,
	input: StockPolicyWrite
): Promise<{ policy: StockPolicy; changed: boolean }> {
	const current = await readStockPolicyForWrite(db, branch);
	const next = planStockPolicyChange(current, input);
	if (next === current) return { policy: current, changed: false };

	const result = await stockPolicyDisableStatement(db, branch, input).run();
	// D1 may include AFTER-trigger history inserts in changes; zero alone means CAS miss.
	if (Number(result.meta.changes ?? 0) === 0) {
		throw new StockPolicyConflictError(
			'Pengaturan stok berubah di perangkat lain. Muat ulang lalu coba lagi.'
		);
	}
	return { policy: next, changed: true };
}
