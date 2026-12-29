import worker from '../../lib/server/realtimeWorker.js';
import { flushAuditLogOutbox as flushCanonicalOutbox } from '../../lib/server/auditLog';
import { createTestD1 } from './testD1';

export const NOW = Date.UTC(2026, 6, 3, 3);
export const RECENT = '2026-07-02T00:00:00.000Z';
export const OLD = '2020-01-01T00:00:00.000Z';
export const OLD_MS = Date.parse(OLD);

export type Db = Awaited<ReturnType<typeof createTestD1>>['db'];

export async function createRetentionFixture() {
	const handles: Awaited<ReturnType<typeof createTestD1>>[] = [];
	try {
		for (let i = 0; i < 3; i++) handles.push(await createTestD1());
		const [sam, bal, ber] = handles.map((h) => h.db);
		return {
			sam,
			bal,
			ber,
			env: {
				DB_SAMARINDA_GROUP: sam,
				DB_BALIKPAPAN_GROUP: bal,
				DB_BERAU_GROUP: ber,
				AUDIT_MAINTENANCE_QUERY_BUDGET: 900
			},
			close: async () => {
				for (const h of handles.reverse()) await h.close();
			}
		};
	} catch (error) {
		for (const h of handles.reverse()) await h.close();
		throw error;
	}
}

export type RetentionFixture = Awaited<ReturnType<typeof createRetentionFixture>>;

// Freeze domain time explicitly; SDK TLS/process timers must keep their real wall clock.
export const flushAuditLogOutbox = (db: Db, branch: Parameters<typeof flushCanonicalOutbox>[1]) =>
	flushCanonicalOutbox(db, branch, 100, NOW);

export const retentionPayload = (id: string) =>
	JSON.stringify({
		action: 'owned-audit',
		entityType: 'uji',
		entityId: id,
		transactionId: id,
		amount: 0,
		session: { userId: 'owned-actor', username: '', role: 'pemilik' },
		metadata: { marker: 'ü🧾', nested: { retained: true } },
		ipHash: ''
	});

export async function enqueueOutbox(
	db: Db,
	id: string,
	branch = 'samarinda',
	body = retentionPayload(id),
	at = RECENT,
	attempts = 0
) {
	await db
		.prepare(
			'INSERT INTO audit_log_outbox(id,cabang_id,payload,attempt_count,created_at,updated_at) VALUES(?,?,?,?,?,?)'
		)
		.bind(id, branch, body, attempts, at, at)
		.run();
}

export async function countRows(db: Db, table: string, where = '1=1') {
	return Number(
		await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).first<number>('n')
	);
}

export async function runScheduledTick(env: RetentionFixture['env'], cron = '0 3 * * *') {
	await worker.scheduled({ cron, scheduledTime: NOW }, env);
}
