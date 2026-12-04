import { error as kitError } from '@sveltejs/kit';
import type { D1Database } from '@cloudflare/workers-types';
import type { AuthSession } from '$lib/server/sessionStore';
import type { BranchContext } from '$lib/server/branchResolver';
import { getRawDb } from '$lib/server/dataApiHelpers';

export const PROTECTED_PAGES = ['beranda', 'laporan', 'pengaturan', 'catat'] as const;
export type ProtectedPage = (typeof PROTECTED_PAGES)[number];

export function isProtectedPage(value: unknown): value is ProtectedPage {
	return typeof value === 'string' && PROTECTED_PAGES.includes(value as ProtectedPage);
}

export function parsePageList(value: unknown): string[] {
	if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
	if (typeof value !== 'string' || !value.trim()) return [];
	const parsed = JSON.parse(value) as unknown;
	if (!Array.isArray(parsed)) throw new Error('Daftar halaman tidak valid');
	return parsed.filter((item): item is string => typeof item === 'string');
}

export function getPageUnlockExpiresAt(
	session: AuthSession,
	pages: readonly ProtectedPage[] = PROTECTED_PAGES
): number {
	const expiresAt = Math.min(Number(session.unlockExpiresAt || 0), session.expiresAt);
	return expiresAt > Date.now() && pages.every((page) => session.unlockedPages?.includes(page))
		? expiresAt
		: 0;
}

export async function requirePageAccess(
	rawDb: D1Database,
	session: AuthSession,
	page: ProtectedPage
): Promise<{ offlineSummary: boolean }> {
	if (session.role === 'pemilik' || session.role === 'admin') return { offlineSummary: true };

	const settings = (await rawDb
		.prepare(
			'SELECT pin, pin_hash, halaman_terkunci FROM pengaturan WHERE cabang_id = ? AND kunci IS NULL LIMIT 1'
		)
		.bind(session.branch)
		.first()) as {
		pin?: string | null;
		pin_hash?: string | null;
		halaman_terkunci?: unknown;
	} | null;

	if (!settings) return { offlineSummary: true };

	const pinConfigured = Boolean(settings.pin_hash || (settings.pin && settings.pin !== '1234'));
	if (!pinConfigured) {
		// PIN belum dikonfigurasi pemilik: auto-bypass agar operasional kasir tidak terblokir
		return { offlineSummary: true };
	}

	let lockedPages: string[];
	try {
		lockedPages = parsePageList(settings.halaman_terkunci);
	} catch {
		throw kitError(500, 'Konfigurasi halaman terkunci tidak valid');
	}
	if (!lockedPages.includes(page)) return { offlineSummary: true };

	// A temporary online PIN unlock never authorizes a persistent offline copy.
	if (getPageUnlockExpiresAt(session, [page])) return { offlineSummary: false };

	throw kitError(403, 'PIN_REQUIRED');
}

/**
 * Laci shift yang sedang berjalan selalu boleh dibaca kasir (buka/tutup toko).
 * Sesi lain adalah riwayat omzet, jadi mengikuti kunci halaman yang sama dengan
 * dashboard/laporan; tanpa ini kunci PIN bisa dilewati lewat endpoint sebelah.
 */
export async function requireSessionReadAccessForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: AuthSession,
	sesiTokoId: string,
	page: ProtectedPage
): Promise<void> {
	if (session.role === 'pemilik' || session.role === 'admin') return;
	const rawDb = getRawDb(platform, branch);
	const active = await rawDb
		.prepare('SELECT 1 FROM sesi_toko WHERE cabang_id = ? AND id = ? AND is_active = 1 LIMIT 1')
		.bind(branch, sesiTokoId)
		.first();
	if (active) return;
	await requirePageAccess(rawDb, session, page);
}

// KENAPA: route HTTP hanya boleh auth + parse + respons; resolusi DB milik
// boundary server agar route tidak masuk allowlist import DB langsung.
export function requirePageAccessForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: AuthSession,
	page: ProtectedPage
) {
	return requirePageAccess(getRawDb(platform, branch), session, page);
}
