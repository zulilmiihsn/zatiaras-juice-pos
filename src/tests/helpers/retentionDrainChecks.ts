import assert from 'node:assert/strict';
import worker from '../../lib/server/realtimeWorker.js';
import { BranchMaintenanceAlarm } from '../../lib/server/branchMaintenanceAlarm';
import { RETENTION_ROWS_PER_TABLE } from '../../lib/server/technicalRetention';
import { AUDIT_SINK_CONFLICT_ATTEMPTS } from '../../lib/server/auditDrain';
import {
	NOW,
	OLD,
	OLD_MS,
	RECENT,
	countRows as count,
	enqueueOutbox as enqueue,
	flushAuditLogOutbox,
	retentionPayload as payload,
	runScheduledTick as tick,
	type Db,
	type RetentionFixture
} from './retentionFixture';

export async function verifyTransientHeadAndQuarantine(f: RetentionFixture): Promise<void> {
	await enqueue(f.sam, 'owned-malformed', 'samarinda', '{', RECENT);
	await f.sam.batch(
		Array.from({ length: 100 }, (_, i) =>
			f.sam
				.prepare(
					'INSERT INTO audit_log_outbox(id,cabang_id,payload,created_at,updated_at) VALUES(?,?,?,?,?)'
				)
				.bind(`outage-${i}`, 'samarinda', payload(`outage-${i}`), RECENT, RECENT)
		)
	);
	await f.sam.batch(
		Array.from({ length: 37 }, (_, i) =>
			f.sam
				.prepare(
					'INSERT INTO audit_log_outbox(id,cabang_id,payload,created_at,updated_at) VALUES(?,?,?,?,?)'
				)
				.bind(
					`healthy-${i}`,
					'samarinda',
					payload(`healthy-${i}`),
					'2026-07-02T01:00:00.000Z',
					RECENT
				)
		)
	);
	await f.sam
		.prepare(
			"CREATE TRIGGER owned_sink_outage BEFORE INSERT ON audit_logs WHEN NEW.id LIKE 'outage-%' BEGIN SELECT RAISE(ABORT,'OWNED_TRANSIENT_OUTAGE'); END;"
		)
		.run();
	await tick(f.env);
	assert.equal(
		await count(f.sam, 'audit_log_outbox'),
		100,
		'Transient outage must not be quarantined repeatedly within one run'
	);
	assert.equal(
		await count(f.sam, 'audit_logs'),
		37,
		'Healthy rows behind an entire failed page must progress'
	);
	const attempts = await f.sam
		.prepare('SELECT MIN(attempt_count) AS lo,MAX(attempt_count) AS hi FROM audit_log_outbox')
		.first<{ lo: number; hi: number }>();
	assert.deepEqual({ ...attempts }, { lo: 1, hi: 1 });
	const q = await f.sam
		.prepare('SELECT payload,created_at FROM audit_log_quarantine WHERE id=?')
		.bind('owned-malformed')
		.first<{ payload: string; created_at: string }>();
	assert.deepEqual({ ...q }, { payload: '{', created_at: RECENT });
	await f.sam.prepare('DROP TRIGGER owned_sink_outage').run();
	await worker.scheduled({ cron: '* * * * *', scheduledTime: NOW + 120000 }, f.env);
	assert.equal(await count(f.sam, 'audit_log_outbox'), 0);
	assert.equal(await count(f.sam, 'audit_logs'), 137);
}

export async function verifyBoundedTechnicalRetention(f: RetentionFixture): Promise<void> {
	const cutoff = new Date(NOW - 90 * 86400000).toISOString();
	for (const table of ['audit_logs', 'error_events', 'request_metrics']) {
		const extra =
			table === 'audit_logs'
				? ',action,entity_type'
				: table === 'error_events'
					? ',source,message'
					: ',method,path,status,duration_ms';
		const values =
			table === 'audit_logs'
				? ",'x','uji'"
				: table === 'error_events'
					? ",'owned','marker'"
					: ",'GET','/owned',200,1";
		await f.sam
			.prepare(
				`INSERT INTO ${table}(id,cabang_id,created_at${extra}) VALUES('old','samarinda',?${values}),('boundary','samarinda',?${values}),('new','samarinda',?${values})`
			)
			.bind(OLD, cutoff, RECENT)
			.run();
	}
	await f.sam
		.prepare(
			'INSERT INTO audit_log_quarantine(id,cabang_id,payload,created_at,quarantined_at) VALUES(?,?,?,?,?)'
		)
		.bind('old', 'samarinda', '{}', OLD, OLD)
		.run();
	await f.sam
		.prepare(
			"INSERT INTO antrean_notification_events(event_id,cabang_id,buku_kas_id,idempotency_key,created_at) VALUES('pending','samarinda','owned-bk','pk',?),('free','samarinda','none','fk',?),('new','samarinda','none','nk',?)"
		)
		.bind(OLD, OLD, RECENT)
		.run();
	await f.sam
		.prepare(
			"INSERT INTO antrean_notification_deliveries(event_id,cabang_id,device_id,context_id,state,next_attempt_at,lease_until) VALUES('pending','samarinda','pending-device','ctx','pending',?,0),('pending','samarinda','leased-device','ctx','leased',?,?),('free','samarinda','terminal-device','ctx','sent',?,0)"
		)
		.bind(OLD_MS, OLD_MS, NOW + 60000, OLD_MS)
		.run();
	for (const [branch, id, active, expiry] of [
		['samarinda', 'dead', 0, OLD_MS],
		['samarinda', 'live', 1, OLD_MS],
		['samarinda', 'recent', 0, NOW],
		['berau', 'foreign-active', 1, OLD_MS]
	] as const) {
		await f.sam
			.prepare(
				'INSERT INTO antrean_notification_devices(device_id,token_hash,cabang_id,user_id,session_id,context_id,active,sound_enabled,expires_at,baseline_cursor,seen_cursor,delivered_cursor,dispatch_cursor,updated_at) VALUES(?,?,?,?,?,?,?,1,?,0,0,0,0,?)'
			)
			.bind(id, 'owned-hash', branch, 'owned-user', 'owned-session', 'ctx', active, expiry, OLD_MS)
			.run();
	}
	await f.sam
		.prepare(
			"INSERT INTO profil(id,cabang_id,username,password,role) VALUES('business-profile','samarinda','owned-profile','unusable-fixture-hash','pemilik')"
		)
		.run();
	await tick(f.env);
	for (const table of ['audit_logs', 'error_events', 'request_metrics'])
		assert.equal(await count(f.sam, table), 2);
	assert.equal(await count(f.sam, 'audit_log_quarantine'), 0);
	assert.equal(await count(f.sam, 'antrean_notification_deliveries'), 2);
	assert.equal(await count(f.sam, 'antrean_notification_events'), 2);
	assert.equal(await count(f.sam, 'antrean_notification_devices'), 3);
	assert.equal(await count(f.sam, 'profil'), 1);
}

export async function verifyMaintenanceAlarmLifecycle(f: RetentionFixture): Promise<void> {
	const originalNow = Date.now;
	let now = NOW;
	let next: number | null = null;
	const data = new Map<string, unknown>();
	const HOUR = 3_600_000;
	const alarm = new BranchMaintenanceAlarm(
		{
			storage: {
				async get<T>(key: string) {
					return data.get(key) as T | undefined;
				},
				async put<T>(key: string, value: T) {
					data.set(key, value);
				},
				async getAlarm() {
					return next;
				},
				async setAlarm(time: number | Date) {
					next = Number(time);
				}
			}
		},
		{ ...f.env, BRANCH_ACCOUNT_MODE: 'backend', BRANCH_ACCOUNT_IDENTITY: 'balikpapan' }
	);
	const start = () =>
		alarm.fetch(new Request('https://maintenance.internal/start', { method: 'POST' }));
	try {
		Date.now = () => now;
		assert.equal((await start()).status, 204);
		assert.equal(next, NOW + HOUR);
		now += HOUR;
		assert.equal((await start()).status, 204);
		assert.equal(next, now);
		const oldError = () =>
			f.bal
				.prepare(
					"INSERT INTO error_events(id,cabang_id,source,message,created_at) VALUES('old','balikpapan','owned','old',?)"
				)
				.bind(OLD)
				.run();
		await oldError();
		await alarm.alarm();
		assert.equal(next, now + HOUR);
		assert.equal(await count(f.bal, 'error_events'), 0);
		await oldError();
		await enqueue(f.bal, 'hourly', 'balikpapan');
		now += HOUR;
		await alarm.alarm();
		assert.equal(await count(f.bal, 'error_events'), 1);
		assert.equal(await count(f.bal, 'audit_logs', "id='hourly'"), 1);
		now += 24 * HOUR;
		await alarm.alarm();
		assert.equal(await count(f.bal, 'error_events'), 0);
	} finally {
		Date.now = originalNow;
	}
}

export async function verifyCanonicalDrainRacesAndConflicts(f: RetentionFixture): Promise<void> {
	await enqueue(f.sam, 'same-intent');
	const result = await Promise.all([
		flushAuditLogOutbox(f.sam, 'samarinda'),
		flushAuditLogOutbox(f.sam, 'samarinda')
	]);
	assert.equal(
		result.reduce((a, b) => a + b, 0),
		1
	);
	assert.equal(await count(f.sam, 'audit_logs'), 1);
	assert.equal(await count(f.sam, 'audit_log_outbox'), 0);
	await enqueue(f.sam, 'changed-source');
	let altered = false;
	const changed = payload('new-exact-identity');
	const adapter = {
		prepare: (sql: string) => f.sam.prepare(sql),
		batch: async (statements: Parameters<Db['batch']>[0]) => {
			if (!altered) {
				altered = true;
				await f.sam
					.prepare("UPDATE audit_log_outbox SET payload=? WHERE id='changed-source'")
					.bind(changed)
					.run();
			}
			return f.sam.batch(statements);
		}
	} as Db;
	assert.equal(await flushAuditLogOutbox(adapter, 'samarinda'), 0);
	assert.equal(
		await f.sam
			.prepare("SELECT payload FROM audit_log_outbox WHERE id='changed-source'")
			.first('payload'),
		changed
	);
	assert.equal(await count(f.sam, 'audit_logs'), 1);
	assert.equal(await flushAuditLogOutbox(f.sam, 'samarinda'), 1);
	await enqueue(f.sam, 'sink-conflict');
	await f.sam
		.prepare(
			"INSERT INTO audit_logs(id,cabang_id,action,entity_type,created_at) VALUES('sink-conflict','samarinda','DIFFERENT_INTENT','uji',?)"
		)
		.bind(RECENT)
		.run();
	assert.equal(await flushAuditLogOutbox(f.sam, 'samarinda'), 0);
	assert.equal(await count(f.sam, 'audit_log_outbox'), 1);
	assert.equal(
		await f.sam.prepare("SELECT action FROM audit_logs WHERE id='sink-conflict'").first('action'),
		'DIFFERENT_INTENT'
	);
	const conflictPayload = await f.sam
		.prepare("SELECT payload FROM audit_log_outbox WHERE id='sink-conflict'")
		.first('payload');
	// Deterministic conflict stops retrying once confirmed; exact bytes move to quarantine, sink untouched.
	for (let attempt = 1; attempt < AUDIT_SINK_CONFLICT_ATTEMPTS; attempt++)
		assert.equal(await flushAuditLogOutbox(f.sam, 'samarinda'), 0);
	assert.equal(await count(f.sam, 'audit_log_outbox'), 1);
	assert.equal(await flushAuditLogOutbox(f.sam, 'samarinda'), 0);
	assert.equal(await count(f.sam, 'audit_log_outbox'), 0);
	assert.equal(
		await f.sam
			.prepare(
				"SELECT payload FROM audit_log_quarantine WHERE id='sink-conflict' AND reason='AUDIT_SINK_CONFLICT'"
			)
			.first('payload'),
		conflictPayload
	);
	assert.equal(
		await f.sam.prepare("SELECT action FROM audit_logs WHERE id='sink-conflict'").first('action'),
		'DIFFERENT_INTENT'
	);
}

export async function verifyQuarantineFailureAndBoundedDeletes(f: RetentionFixture): Promise<void> {
	const large = JSON.stringify({
		action: 'owned',
		entityType: 'uji',
		metadata: { large: 'ü🧾'.repeat(15000) }
	});
	await enqueue(f.sam, 'oversized', 'samarinda', large);
	await enqueue(f.sam, 'old-review', 'samarinda', payload('old-review'), OLD);
	await f.sam
		.prepare(
			"CREATE TRIGGER owned_quarantine_outage BEFORE INSERT ON audit_log_quarantine BEGIN SELECT RAISE(ABORT,'OWNED_QUARANTINE_OUTAGE'); END;"
		)
		.run();
	await tick(f.env);
	assert.equal(await count(f.sam, 'audit_log_outbox'), 2);
	assert.equal(await count(f.sam, 'audit_log_quarantine'), 0);
	assert.equal(await count(f.sam, 'audit_logs'), 0);
	await f.sam.prepare('DROP TRIGGER owned_quarantine_outage').run();
	await worker.scheduled({ cron: '* * * * *', scheduledTime: NOW + 120000 }, f.env);
	assert.equal(await count(f.sam, 'audit_log_outbox'), 0);
	assert.equal(await count(f.sam, 'audit_log_quarantine'), 2);
	assert.equal(
		await f.sam
			.prepare("SELECT payload FROM audit_log_quarantine WHERE id='oversized'")
			.first('payload'),
		large
	);
	assert.equal(
		await f.sam
			.prepare("SELECT created_at FROM audit_log_quarantine WHERE id='old-review'")
			.first('created_at'),
		OLD
	);
	await f.sam.batch(
		Array.from({ length: 250 }, (_, i) =>
			f.sam
				.prepare(
					'INSERT INTO audit_log_outbox(id,cabang_id,payload,created_at,updated_at) VALUES(?,?,?,?,?)'
				)
				.bind(`original-250-${i}`, 'samarinda', payload(`original-250-${i}`), RECENT, RECENT)
		)
	);
	await f.sam
		.prepare(
			"INSERT INTO error_events(id,cabang_id,source,message,created_at) WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?) SELECT 'bounded-' || i, 'samarinda', 'owned', 'marker', ? FROM n"
		)
		.bind(RETENTION_ROWS_PER_TABLE + 35, OLD)
		.run();
	await tick(f.env);
	assert.equal(await count(f.sam, 'audit_logs'), 250);
	assert.equal(
		await count(f.sam, 'error_events'),
		35,
		'One tick may delete only its bounded technical page'
	);
	await f.sam
		.prepare(
			"INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal,created_at,metode_bayar,preparation_state,stock_policy_mode,stock_policy_revision) VALUES('active-order','samarinda','2020-01-01T00:00:00.000Z','pos','in','pendapatan_usaha',1000,?,'tunai','pending','tracked',0)"
		)
		.bind(OLD)
		.run();
	await f.sam
		.prepare(
			"INSERT INTO antrean_notification_events(event_id,cabang_id,buku_kas_id,idempotency_key,created_at) VALUES('active-no-delivery','samarinda','active-order','owned-active-key',?)"
		)
		.bind(OLD)
		.run();
	await tick(f.env);
	assert.equal(
		await count(f.sam, 'antrean_notification_events', "event_id='active-no-delivery'"),
		1
	);
	assert.equal(
		await f.sam.prepare("SELECT nominal FROM buku_kas WHERE id='active-order'").first('nominal'),
		1000
	);
	assert.equal(await count(f.sam, 'audit_log_quarantine'), 2);
}
