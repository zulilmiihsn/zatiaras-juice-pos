import assert from 'node:assert/strict';
import { branchContext } from '../../lib/server/branchResolver';
import { createTestD1 } from './testD1';

export const { db, close } = await createTestD1();
export const samarinda = branchContext('samarinda');
export const balikpapan = branchContext('balikpapan');
export const actor = { userId: 'owner-1', role: 'pemilik' };

export function event(
	method: 'GET' | 'PUT',
	role: string,
	url = 'https://test.invalid/api/pengaturan/stok',
	body?: unknown,
	branch = 'samarinda',
	realtimeFail = false
) {
	return {
		request: new Request(url, {
			method,
			body: body === undefined ? undefined : JSON.stringify(body),
			headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }
		}),
		url: new URL(url),
		locals: {
			authSession: {
				id: 'session-1',
				userId: 'owner-1',
				username: 'owner',
				role,
				branch,
				createdAt: 0,
				expiresAt: 1,
				unlockedPages: [],
				unlockExpiresAt: 0
			}
		},
		platform: {
			env: {
				DB_SAMARINDA_GROUP: db,
				DB_BALIKPAPAN_GROUP: db,
				REALTIME_HUB: realtimeFail
					? {
							idFromName: () => 'id',
							get: () => ({ fetch: async () => Promise.reject(new Error('realtime down')) })
						}
					: undefined
			}
		}
	};
}

export async function expectStatus(run: () => unknown, status: number): Promise<void> {
	await assert.rejects(
		async () => run(),
		(error: { status?: number }) => error.status === status
	);
}
