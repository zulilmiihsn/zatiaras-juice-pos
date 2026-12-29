import { branchContext } from '../../lib/server/branchResolver';
import { queueApiEvent } from './queueFixture';
import { createTestD1 } from './testD1';

export const { db, close } = await createTestD1();
export const samarinda = branchContext('samarinda');
export const ownerSession = {
	id: 'session-antrean-owner',
	userId: 'owner-antrean',
	username: 'owner',
	role: 'pemilik',
	branch: 'samarinda',
	createdAt: 0,
	expiresAt: Date.now() + 60_000,
	unlockedPages: [],
	unlockExpiresAt: 0
};
export const apiEvent = queueApiEvent.bind(null, db);
