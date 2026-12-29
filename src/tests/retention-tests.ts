import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../lib/server/realtimeWorker.js';
import { createTestD1 } from './helpers/testD1';
import { cleanTechnicalRows } from '../lib/server/technicalRetention';
import { branchContext } from '../lib/server/branchResolver';
import {
	NOW,
	OLD,
	OLD_MS,
	RECENT,
	countRows as count,
	createRetentionFixture as fixture,
	enqueueOutbox as enqueue,
	flushAuditLogOutbox,
	retentionPayload as payload,
	runScheduledTick as tick
} from './helpers/retentionFixture';
import {
	verifyBoundedTechnicalRetention,
	verifyCanonicalDrainRacesAndConflicts,
	verifyMaintenanceAlarmLifecycle,
	verifyQuarantineFailureAndBoundedDeletes,
	verifyTransientHeadAndQuarantine
} from './helpers/retentionDrainChecks';

await test('legacy cutover pause retains audit and skips the scheduled writer', async () => {
	const f = await fixture();
	try {
		await enqueue(f.sam, 'pause-audit');
		const env = { ...f.env, LEGACY_CUTOVER_STATE: 'paused' };
		for (const cron of ['* * * * *', '0 3 * * *']) {
			assert.equal(await worker.scheduled({ cron, scheduledTime: NOW }, env), undefined);
			assert.equal(await count(f.sam, 'audit_log_outbox', "id='pause-audit'"), 1);
			assert.equal(await count(f.sam, 'audit_logs', "id='pause-audit'"), 0);
		}
		await tick(f.env, '* * * * *');
		assert.equal(await count(f.sam, 'audit_log_outbox', "id='pause-audit'"), 0);
		assert.equal(await count(f.sam, 'audit_logs', "id='pause-audit'"), 1);
	} finally {
		await f.close();
	}
});

await test('scheduled audit preserves original event time, zero and complete canonical envelope; minute does not clean', async () => {
	const f = await fixture();
	try {
		await tick(f.env, '* * * * *');
		await enqueue(f.sam, 'owned-envelope');
		assert.equal(await count(f.sam, 'audit_log_outbox'), 1);
		await tick(f.env);
		const row = await f.sam
			.prepare('SELECT * FROM audit_logs WHERE id=?')
			.bind('owned-envelope')
			.first<Record<string, unknown>>();
		assert.ok(row);
		assert.equal(row.created_at, RECENT, 'Delivery time cannot replace committed event time');
		assert.equal(row.amount, 0, 'Zero is a known amount, not SQL NULL');
		assert.equal(row.actor_user_id, 'owned-actor');
		assert.equal(row.actor_username, '');
		assert.equal(row.actor_role, 'pemilik');
		assert.equal(row.transaction_id, 'owned-envelope');
		assert.equal(row.ip_hash, '');
		assert.deepEqual(JSON.parse(String(row.metadata)), {
			marker: 'ü🧾',
			nested: { retained: true }
		});
		assert.equal(await count(f.sam, 'audit_log_outbox'), 0);
		await tick(f.env);
		assert.equal(await count(f.sam, 'audit_logs'), 1);
	} finally {
		await f.close();
	}
});

await test('actual scheduled sink and exact source deletion are one atomic mutation, including replay', async () => {
	const f = await fixture();
	try {
		await enqueue(f.sam, 'owned-late-delete');
		await f.sam
			.prepare(
				"CREATE TRIGGER owned_late_delete BEFORE DELETE ON audit_log_outbox BEGIN SELECT RAISE(ABORT,'OWNED_LATE_DELETE'); END;"
			)
			.run();
		await tick(f.env);
		assert.equal(
			await count(f.sam, 'audit_logs'),
			0,
			'Delete failure must roll back the sink insert'
		);
		assert.equal(await count(f.sam, 'audit_log_outbox'), 1);
		assert.equal(await count(f.sam, 'audit_log_quarantine'), 0);
		await f.sam.prepare('DROP TRIGGER owned_late_delete').run();
		await worker.scheduled({ cron: '0 3 * * *', scheduledTime: NOW + 120000 }, f.env);
		assert.equal(await count(f.sam, 'audit_logs'), 1);
		assert.equal(await count(f.sam, 'audit_log_outbox'), 0);
	} finally {
		await f.close();
	}
});

await test('transient head failures are attempted once per tick; healthy tail drains and malformed poison is retained in quarantine', async () => {
	const f = await fixture();
	try {
		await verifyTransientHeadAndQuarantine(f);
	} finally {
		await f.close();
	}
});

await test('quarantine collision cannot silently erase a different durable source; manual drain shares atomic policy', async () => {
	const f = await fixture();
	try {
		await enqueue(f.sam, 'owned-quarantine-conflict', 'samarinda', '{');
		await f.sam
			.prepare(
				'INSERT INTO audit_log_quarantine(id,cabang_id,payload,created_at,quarantined_at) VALUES(?,?,?,?,?)'
			)
			.bind('owned-quarantine-conflict', 'samarinda', 'DIFFERENT_EXISTING_BYTES', RECENT, RECENT)
			.run();
		await tick(f.env);
		assert.equal(
			await count(f.sam, 'audit_log_outbox'),
			1,
			'INSERT OR IGNORE quarantine is not evidence the current source is preserved'
		);
		await f.sam.prepare('DELETE FROM audit_log_outbox').run();
		await enqueue(f.sam, 'owned-manual-late');
		await f.sam
			.prepare(
				"CREATE TRIGGER owned_manual_late BEFORE DELETE ON audit_log_outbox BEGIN SELECT RAISE(ABORT,'OWNED_MANUAL_DELETE'); END;"
			)
			.run();
		assert.equal(await flushAuditLogOutbox(f.sam, 'samarinda'), 0);
		assert.equal(await count(f.sam, 'audit_logs'), 0);
		assert.equal(await count(f.sam, 'audit_log_outbox'), 1);
	} finally {
		await f.close();
	}
});

await test('distinct shard scopes retain misplaced tenant rows and drain backlog over1000 with finite per-run budget', async () => {
	const f = await fixture();
	try {
		await enqueue(f.ber, 'owned-misplaced', 'samarinda');
		await f.ber
			.prepare(
				"INSERT INTO audit_logs(id,cabang_id,action,entity_type,created_at) VALUES('owned-misplaced-log','samarinda','x','uji',?)"
			)
			.bind(OLD)
			.run();
		await f.ber.batch(
			Array.from({ length: 1101 }, (_, i) =>
				f.ber
					.prepare(
						'INSERT INTO audit_log_outbox(id,cabang_id,payload,created_at,updated_at) VALUES(?,?,?,?,?)'
					)
					.bind(
						`backlog-${String(i).padStart(4, '0')}`,
						'berau',
						payload(`backlog-${String(i).padStart(4, '0')}`),
						RECENT,
						RECENT
					)
			)
		);
		await enqueue(f.sam, 'owned-sam', 'samarinda');
		await enqueue(f.bal, 'owned-bal', 'balikpapan');
		await tick(f.env);
		assert.equal(await count(f.ber, 'audit_logs', "cabang_id='berau'"), 1000);
		assert.equal(await count(f.ber, 'audit_log_outbox', "cabang_id='berau'"), 101);
		assert.equal(await count(f.ber, 'audit_log_outbox', "id='owned-misplaced'"), 1);
		assert.equal(await count(f.ber, 'audit_logs', "id='owned-misplaced-log'"), 1);
		assert.equal(await count(f.sam, 'audit_logs', "cabang_id='samarinda'"), 1);
		assert.equal(await count(f.bal, 'audit_logs', "cabang_id='balikpapan'"), 1);
		await tick(f.env);
		assert.equal(await count(f.ber, 'audit_logs', "cabang_id='berau'"), 1101);
		assert.equal(await count(f.ber, 'audit_log_outbox', "cabang_id='berau'"), 0);
	} finally {
		await f.close();
	}
});

await test('metric deletion keeps actual instants, unknown dates and other branches scoped', async () => {
	const { db, close } = await createTestD1();
	try {
		const cutoff = NOW - 90 * 86400000;
		const shifted = (hours: number, offset: string) =>
			new Date(cutoff + hours * 3600000).toISOString().replace('Z', offset);
		const insert = `INSERT INTO request_metrics(id,cabang_id,method,path,status,duration_ms,created_at)
			VALUES(?,?,'GET','/fixture',200,5,?)`;
		await db.batch([
			db.prepare(insert).bind('old-offset', 'samarinda', shifted(1, '+02:00')),
			db.prepare(insert).bind('new-offset', 'samarinda', shifted(-1, '-02:00')),
			db.prepare(insert).bind('boundary', 'samarinda', new Date(cutoff).toISOString()),
			db.prepare(insert).bind('invalid', 'samarinda', 'not-a-date'),
			db.prepare(insert).bind('missing', 'samarinda', null),
			db.prepare(insert).bind('foreign', 'berau', OLD)
		]);
		const budget = { remaining: 2, used: 0 };
		assert.equal(await cleanTechnicalRows(db, branchContext('samarinda'), NOW, budget), 1);
		assert.deepEqual(budget, { remaining: 0, used: 2 });
		const { results } = await db
			.prepare('SELECT id FROM request_metrics ORDER BY id')
			.all<{ id: string }>();
		assert.deepEqual(
			results.map((row) => row.id),
			['boundary', 'foreign', 'invalid', 'missing', 'new-offset']
		);
	} finally {
		await close();
	}
});

await test('bounded technical retention preserves exact cutoff, active references, registry tenant routing and business data', async () => {
	const f = await fixture();
	try {
		await verifyBoundedTechnicalRetention(f);
	} finally {
		await f.close();
	}
});
await test('backend maintenance only drains and retains its own branch, including its local notification registry', async () => {
	const f = await fixture();
	try {
		const env = { ...f.env, BRANCH_ACCOUNT_MODE: 'backend', BRANCH_ACCOUNT_IDENTITY: 'balikpapan' };
		await enqueue(f.bal, 'local-audit', 'balikpapan');
		await enqueue(f.bal, 'foreign-audit', 'berau');
		await enqueue(f.sam, 'other-database-audit', 'samarinda');
		for (const [id, branch] of [
			['local-dead', 'balikpapan'],
			['foreign-dead', 'berau']
		]) {
			await f.bal
				.prepare(
					`INSERT INTO antrean_notification_devices
				(device_id,token_hash,cabang_id,user_id,session_id,context_id,active,sound_enabled,expires_at,baseline_cursor,seen_cursor,delivered_cursor,dispatch_cursor,updated_at)
				VALUES(?,'hash',?,'operator','session','context',0,1,?,0,0,0,0,?)`
				)
				.bind(id, branch, OLD_MS, OLD_MS)
				.run();
		}
		await assert.rejects(() =>
			worker.scheduled(
				{ cron: '0 3 * * *', scheduledTime: NOW },
				{ ...env, BRANCH_ACCOUNT_IDENTITY: 'unknown' }
			)
		);
		assert.equal(await count(f.bal, 'audit_log_outbox'), 2);
		const result = await worker.scheduled({ cron: '0 3 * * *', scheduledTime: NOW }, env);
		assert.equal(result?.missingBindings, 0);
		assert.equal(result?.delivered, 1);
		assert.equal(await count(f.bal, 'audit_logs', "id='local-audit'"), 1);
		assert.equal(await count(f.bal, 'audit_log_outbox', "id='foreign-audit'"), 1);
		assert.equal(await count(f.sam, 'audit_log_outbox'), 1);
		assert.equal(await count(f.bal, 'antrean_notification_devices', "device_id='local-dead'"), 0);
		assert.equal(await count(f.bal, 'antrean_notification_devices', "device_id='foreign-dead'"), 1);
	} finally {
		await f.close();
	}
});

await test('maintenance alarm arms once, re-arms on tick, and only runs daily cleanup once per day', async () => {
	const f = await fixture();
	try {
		await verifyMaintenanceAlarmLifecycle(f);
	} finally {
		await f.close();
	}
});

await test('minute audit recovery bypasses an entire failed quota without running daily retention', async () => {
	const f = await fixture();
	try {
		await f.sam.batch(
			Array.from({ length: 500 }, (_, i) =>
				f.sam
					.prepare(
						'INSERT INTO audit_log_outbox(id,cabang_id,payload,created_at,updated_at) VALUES(?,?,?,?,?)'
					)
					.bind(`blocked-${i}`, 'samarinda', payload(`blocked-${i}`), RECENT, RECENT)
			)
		);
		await enqueue(
			f.sam,
			'minute-tail',
			'samarinda',
			payload('minute-tail'),
			'2026-07-02T01:00:00.000Z'
		);
		await f.sam
			.prepare(
				"INSERT INTO error_events(id,cabang_id,source,message,created_at) VALUES('minute-old','samarinda','owned','retained',?)"
			)
			.bind(OLD)
			.run();
		await f.sam
			.prepare(
				"CREATE TRIGGER owned_quota_outage BEFORE INSERT ON audit_logs WHEN NEW.id LIKE 'blocked-%' BEGIN SELECT RAISE(ABORT,'OWNED_QUOTA_OUTAGE'); END;"
			)
			.run();
		await tick(f.env);
		await f.sam
			.prepare(
				"INSERT INTO error_events(id,cabang_id,source,message,created_at) VALUES('minute-old-after-daily','samarinda','owned','retained',?)"
			)
			.bind(OLD)
			.run();
		await worker.scheduled({ cron: '* * * * *', scheduledTime: NOW + 60000 }, f.env);
		assert.equal(await count(f.sam, 'audit_logs', "id='minute-tail'"), 1);
		assert.equal(await count(f.sam, 'audit_log_outbox'), 500);
		assert.equal(await count(f.sam, 'error_events', "id='minute-old-after-daily'"), 1);
	} finally {
		await f.close();
	}
});
await test('canonical drain races/replay, changed source and conflicting sink preserve durable intent', async () => {
	const f = await fixture();
	try {
		await verifyCanonicalDrainRacesAndConflicts(f);
	} finally {
		await f.close();
	}
});
await test('quarantine failure/oversize/old event retain exact bytes; bounded deletes keep live business/reference records', async () => {
	const f = await fixture();
	try {
		await verifyQuarantineFailureAndBoundedDeletes(f);
	} finally {
		await f.close();
	}
});
await test('default/invalid maintenance quota fails safe and resumes source on next minute', async () => {
	const f = await fixture();
	try {
		await f.ber.batch(
			Array.from({ length: 310 }, (_, i) =>
				f.ber
					.prepare(
						'INSERT INTO audit_log_outbox(id,cabang_id,payload,created_at,updated_at) VALUES(?,?,?,?,?)'
					)
					.bind(`quota-${i}`, 'berau', payload(`quota-${i}`), RECENT, RECENT)
			)
		);
		const report = await worker.scheduled(
			{ cron: '0 3 * * *', scheduledTime: NOW },
			{ ...f.env, AUDIT_MAINTENANCE_QUERY_BUDGET: undefined }
		);
		assert.ok(report);
		assert.equal(report.queryBudget, 40);
		assert.ok(report.queries <= 40);
		assert.equal(report.exhausted, true);
		const delivered = await count(f.ber, 'audit_logs');
		assert.ok(delivered > 0 && delivered < 310);
		assert.equal(await count(f.ber, 'audit_log_outbox'), 310 - delivered);
		const invalid = await worker.scheduled(
			{ cron: '* * * * *', scheduledTime: NOW + 60000 },
			{ ...f.env, AUDIT_MAINTENANCE_QUERY_BUDGET: 901 }
		);
		assert.ok(invalid);
		assert.equal(invalid.queryBudget, 40);
		assert.equal(invalid.invalidBudgetSetting, true);
		assert.ok(invalid.queries <= 40);
		assert.equal(await count(f.ber, 'audit_logs'), 310);
		assert.equal(await count(f.ber, 'audit_log_outbox'), 0);
	} finally {
		await f.close();
	}
});
await test('failed shard cannot starve healthy groups under the default quota; daily cleanup has reserved capacity', async () => {
	const f = await fixture();
	try {
		await f.sam.batch(
			Array.from({ length: 500 }, (_, i) =>
				f.sam
					.prepare(
						'INSERT INTO audit_log_outbox(id,cabang_id,payload,created_at,updated_at) VALUES(?,?,?,?,?)'
					)
					.bind(`storm-${i}`, 'samarinda', payload(`storm-${i}`), RECENT, RECENT)
			)
		);
		await enqueue(f.ber, 'healthy-default', 'berau', payload('healthy-default'));
		await f.sam
			.prepare(
				"CREATE TRIGGER owned_storm BEFORE INSERT ON audit_logs WHEN NEW.id LIKE 'storm-%' BEGIN SELECT RAISE(ABORT,'OWNED_STORM'); END;"
			)
			.run();
		const env = { ...f.env, AUDIT_MAINTENANCE_QUERY_BUDGET: undefined };
		for (let minute = 0; minute < 3; minute++) {
			const report = await worker.scheduled(
				{ cron: '* * * * *', scheduledTime: NOW + 60000 * minute },
				env
			);
			assert.ok(report);
			assert.ok(report.queries <= 40);
		}
		assert.equal(
			await count(f.ber, 'audit_logs'),
			1,
			'Healthy group must progress despite a persistently unavailable earlier shard'
		);
		await f.ber
			.prepare(
				"INSERT INTO error_events(id,cabang_id,source,message,created_at) VALUES('cleanup-last-group','berau','owned','marker',?)"
			)
			.bind(OLD)
			.run();
		await worker.scheduled({ cron: '0 3 * * *', scheduledTime: NOW + 86400000 }, env);
		assert.equal(await count(f.ber, 'error_events'), 0);
		assert.equal(await count(f.sam, 'audit_log_outbox'), 500);
	} finally {
		await f.close();
	}
});
await test('legacy SQL UTC timestamp and explicit offsets respect exact retention cutoff', async () => {
	const f = await fixture();
	try {
		const cutoff = NOW - 90 * 86400000;
		for (const [id, time] of [
			['legacy-boundary', new Date(cutoff).toISOString().replace('T', ' ').replace('.000Z', '')],
			[
				'legacy-future',
				new Date(cutoff + 3600000).toISOString().replace('T', ' ').replace('.000Z', '')
			],
			['offset-boundary', '2026-04-04T11:00:00+08:00'],
			['past', new Date(cutoff - 1000).toISOString()]
		])
			await f.ber
				.prepare(
					"INSERT INTO error_events(id,cabang_id,source,message,created_at) VALUES(?,'berau','owned','marker',?)"
				)
				.bind(id, time)
				.run();
		await tick(f.env);
		assert.equal(
			await count(f.ber, 'error_events'),
			3,
			'Exact/after cutoff must survive regardless of persisted timestamp representation'
		);
	} finally {
		await f.close();
	}
});
await test('daily technical retention prunes expired rate_limits rows and preserves active windows', async () => {
	const f = await fixture();
	try {
		await f.sam
			.prepare(
				'INSERT INTO rate_limits(id,cabang_id,identifier,count,reset_at,updated_at) VALUES(?,?,?,?,?,?)'
			)
			.bind('sam:expired', 'samarinda', 'expired-ip', 5, NOW - 1000, NOW - 2000)
			.run();
		await f.sam
			.prepare(
				'INSERT INTO rate_limits(id,cabang_id,identifier,count,reset_at,updated_at) VALUES(?,?,?,?,?,?)'
			)
			.bind('sam:active', 'samarinda', 'active-ip', 2, NOW + 60_000, NOW - 1000)
			.run();
		await tick(f.env);
		assert.equal(await count(f.sam, 'rate_limits'), 1);
		const remaining = await f.sam
			.prepare('SELECT id FROM rate_limits WHERE cabang_id=?')
			.bind('samarinda')
			.first<{ id: string }>();
		assert.equal(remaining?.id, 'sam:active');
	} finally {
		await f.close();
	}
});
console.log(
	'retention-tests: actual scheduled consumer, fixed time, distinct shards; ' +
		(process.argv.includes('--d1') ? 'workerd D1' : 'SQLite')
);
