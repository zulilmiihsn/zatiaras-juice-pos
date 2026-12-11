import { drizzle } from 'drizzle-orm/d1';
import type { D1Database } from '@cloudflare/workers-types';
import { DomainError } from './domainError.ts';

export const BRANCH_GROUPS = {
	DB_SAMARINDA_GROUP: ['samarinda'],
	DB_BALIKPAPAN_GROUP: ['balikpapan'],
	DB_BERAU_GROUP: ['berau']
} as const;

export type BranchId = (typeof BRANCH_GROUPS)[keyof typeof BRANCH_GROUPS][number];
export type BranchDbBinding = keyof typeof BRANCH_GROUPS;

/**
 * Cabang terverifikasi dari session. Use case kritis (arsip, checkout, AI)
 * hanya menerima tipe ini, bukan string mentah — compiler menolak payload
 * client yang belum lewat verifikasi session.
 * Konstruksi: requireSessionBranch (production) atau branchContext (test/seed).
 */
export type BranchContext = BranchId & { readonly __branchContext: unique symbol };

/** Bungkus BranchId tervalidasi menjadi context. Hanya untuk test/seed. */
export function branchContext(branch: BranchId): BranchContext {
	return branch as BranchContext;
}

const BRANCH_ALIASES: Record<string, BranchId> = {
	samarinda: 'samarinda',
	balikpapan: 'balikpapan',
	berau: 'berau'
};

export function normalizeBranch(input: unknown): BranchId {
	if (typeof input !== 'string') throw new DomainError(400, 'Branch tidak valid', 'INVALID_BRANCH');
	const value = input.trim().toLowerCase();
	const branch = Object.hasOwn(BRANCH_ALIASES, value) ? BRANCH_ALIASES[value] : undefined;
	if (!branch) {
		throw new DomainError(400, 'Branch tidak valid', 'INVALID_BRANCH');
	}
	return branch;
}

/** Outlet situs pesan (zatiarasjuice) per cabang; kebalikannya menentukan cabang tujuan menu publik. */
export const BRANCH_OUTLET: Partial<Record<BranchId, string>> = {
	samarinda: 'juanda',
	berau: 'merah-delima',
	balikpapan: 'kutilang'
};

export function outletForBranch(branch: BranchId): string | null {
	return BRANCH_OUTLET[branch] ?? null;
}

export function branchForOutlet(outletId: string): BranchId | null {
	for (const [branch, outlet] of Object.entries(BRANCH_OUTLET)) {
		if (outlet === outletId) return branch as BranchId;
	}
	return null;
}

export function getBranchDbBinding(branch: BranchId): BranchDbBinding {
	for (const [binding, branches] of Object.entries(BRANCH_GROUPS)) {
		if ((branches as readonly string[]).includes(branch)) {
			return binding as BranchDbBinding;
		}
	}
	throw new DomainError(400, 'Branch tidak valid', 'INVALID_BRANCH');
}

export type PlatformEnv = App.Platform['env'] | Record<string, unknown> | undefined;

export function getD1Database(env: PlatformEnv, branch: BranchId): D1Database {
	const binding = getBranchDbBinding(branch);
	const db = (env as Record<string, unknown> | undefined)?.[binding];
	if (!db) {
		throw new DomainError(503, `Database binding ${binding} tidak tersedia`, 'SERVICE_UNAVAILABLE');
	}
	return db as D1Database;
}

export function getDrizzleDb(platform: App.Platform | undefined, branch: BranchId) {
	return drizzle(getD1Database(platform?.env, branch));
}

/** Tipe instance Drizzle D1 yang dipakai handler /api/data. */
export type DrizzleDb = ReturnType<typeof getDrizzleDb>;

export function requireBranch(input: unknown): BranchId {
	return normalizeBranch(input);
}
