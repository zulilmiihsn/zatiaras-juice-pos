import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/d1';
import {
	PATCH as closeSessionPatch,
	POST as openSessionPost
} from '../../routes/api/sesi-toko/+server';
import { createTestD1 } from './testD1';

// Satu sesi aktif per cabang: buka atomik, kalah 409, retry stabil.

export const { db, close } = await createTestD1();
export const drizzleDb = drizzle(db);
export const session = {
	id: 'session-pemilik-berau',
	userId: 'pemilik-1',
	username: 'pemilik',
	role: 'pemilik',
	branch: 'berau',
	createdAt: 0,
	expiresAt: Date.now() + 60_000,
	unlockedPages: [],
	unlockExpiresAt: 0
};

export const openedIds: string[] = [];
export const otherBranchIds: string[] = [];
export const otherBranchId = `sesi-${randomUUID()}`;
export const siblingBranchId = `sesi-${randomUUID()}`;
otherBranchIds.push(otherBranchId);

export function openPayload(id: string, kasAwal: unknown = 50000) {
	return [{ id, kas_awal: kasAwal, waktu_buka: '2026-10-05T00:00:00.000Z', is_active: true }];
}

export async function activeCount(branch = 'berau') {
	const row = (await db
		.prepare('SELECT COUNT(*) AS n FROM sesi_toko WHERE cabang_id = ? AND is_active = 1')
		.bind(branch)
		.first()) as { n?: number } | null;
	return Number(row?.n ?? 0);
}

function postEvent(branch: 'berau' | 'samarinda' | 'balikpapan', id: string) {
	return {
		request: new Request('https://test.invalid/api/sesi-toko', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ payload: openPayload(id) })
		}),
		locals: { authSession: { ...session, branch } },
		platform: { env: { DB_BERAU_GROUP: db, DB_SAMARINDA_GROUP: db } }
	};
}

function patchEvent(
	branch: 'berau' | 'samarinda' | 'balikpapan',
	id: string,
	payload: Record<string, unknown>
) {
	return {
		request: new Request('https://test.invalid/api/sesi-toko', {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ where: { id }, payload })
		}),
		locals: { authSession: { ...session, branch } },
		platform: { env: { DB_BERAU_GROUP: db, DB_SAMARINDA_GROUP: db } }
	};
}

export function openViaPost(branch: 'berau' | 'samarinda' | 'balikpapan', id: string) {
	return openSessionPost(postEvent(branch, id) as unknown as Parameters<typeof openSessionPost>[0]);
}

export function closeViaPatch(
	branch: 'berau' | 'samarinda' | 'balikpapan',
	id: string,
	payload: Record<string, unknown>
) {
	return closeSessionPatch(
		patchEvent(branch, id, payload) as unknown as Parameters<typeof closeSessionPatch>[0]
	);
}

export async function expectStatus(run: () => unknown, status: number) {
	await assert.rejects(
		async () => run(),
		(error: { status?: number }) => error.status === status
	);
}
