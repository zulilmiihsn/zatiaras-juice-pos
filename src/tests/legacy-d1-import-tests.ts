import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createTestD1 } from './helpers/testD1';
import {
	applyLegacyImportChunks,
	applySingleMigrationD1,
	buildLegacyTransactionPlans,
	chunkLegacyTransactionPlans,
	createD1RestClient,
	filterLegacySnapshotAgainstTarget,
	type D1RestClient,
	type D1Statement,
	type SqlParam
} from '../lib/server/legacyD1Import.ts';
import type { LegacySnapshot } from '../lib/server/legacyMigrationSnapshot.ts';

function wrapLocalD1(db: Awaited<ReturnType<typeof createTestD1>>['db']): D1RestClient {
	return {
		async query(sql: string, params?: SqlParam[]) {
			const stmt = params?.length ? db.prepare(sql).bind(...params) : db.prepare(sql);
			const res = await stmt.all();
			return (res.results ?? []) as Record<string, unknown>[];
		},
		async batch(statements: D1Statement[]) {
			const prepared = statements.map((s) =>
				s.params?.length ? db.prepare(s.sql).bind(...s.params) : db.prepare(s.sql)
			);
			const results = await db.batch(prepared);
			return results.map((r) => ({
				results: (r.results ?? []) as Record<string, unknown>[],
				success: Boolean(r.success)
			}));
		}
	};
}

function makeSnapshot(): LegacySnapshot {
	return {
		headers: [
			{
				id: 'h1',
				transaction_id: 'tx-1',
				amount: 25000,
				waktu: '2026-11-24T03:00:00.000Z',
				created_at: '2026-11-24T03:00:00.000Z',
				sumber: 'pos',
				tipe: 'in',
				jenis: 'pendapatan_usaha',
				payment_method: 'tunai',
				qty: 2,
				description: 'Penjualan POS',
				customer_name: null,
				id_sesi_toko: 's1'
			},
			{
				id: 'h2',
				transaction_id: 'tx-2',
				amount: 18000,
				waktu: '2026-11-24T05:00:00.000Z',
				created_at: '2026-11-24T05:00:00.000Z',
				sumber: 'pos',
				tipe: 'in',
				jenis: 'pendapatan_usaha',
				payment_method: 'non-tunai',
				qty: 1,
				description: 'Penjualan POS',
				customer_name: 'Pelanggan',
				id_sesi_toko: 's1'
			}
		],
		details: [
			{
				id: 'd1',
				buku_kas_id: 'h1',
				transaction_id: 'tx-1',
				produk_id: 'p1',
				custom_name: null,
				qty: 2,
				price: 12500,
				amount: 25000,
				created_at: '2026-11-24T03:00:00.000Z'
			},
			{
				id: 'd2',
				buku_kas_id: 'h2',
				transaction_id: 'tx-2',
				produk_id: null,
				custom_name: 'Jus Custom',
				qty: 1,
				price: 18000,
				amount: 18000,
				created_at: '2026-11-24T05:00:00.000Z'
			}
		],
		sessions: [
			{
				id: 's1',
				opening_cash: 100000,
				opening_time: '2026-11-24T01:00:00.000Z',
				closing_time: '2026-11-24T13:00:00.000Z'
			}
		],
		products: [{ id: 'p1', name: 'Jus Alpukat' }],
		orphanDetails: 0
	};
}

test('filterLegacySnapshotAgainstTarget mengecualikan header cocok jika detail identik dan menolak selisih detail', () => {
	const snapshot = makeSnapshot();
	const targetHeaders = [
		{ id: 'h1', transactionId: 'tx-1', amount: 25000, time: '2026-11-24T03:00:00.000Z' }
	];
	const targetDetails = [
		{ buku_kas_id: 'h1', produk_id: 'p1', nama_kustom: null, jumlah: 2, nominal: 25000 }
	];
	const filtered = filterLegacySnapshotAgainstTarget(snapshot, targetHeaders, targetDetails, {
		expectedMatched: 1
	});
	assert.deepEqual(filtered.excludedHeaderIds, ['h1']);
	assert.equal(filtered.candidateSnapshot.headers.length, 1);
	assert.equal(filtered.candidateSnapshot.headers[0].id, 'h2');
	assert.equal(filtered.candidateSnapshot.details.length, 1);
	assert.equal(filtered.summary.matched, 1);
	assert.equal(filtered.summary.unmatched, 1);

	assert.throws(
		() =>
			filterLegacySnapshotAgainstTarget(snapshot, targetHeaders, [
				{ buku_kas_id: 'h1', produk_id: 'p1', nama_kustom: null, jumlah: 1, nominal: 25000 }
			]),
		/tidak identik/
	);
	assert.throws(
		() =>
			filterLegacySnapshotAgainstTarget(snapshot, targetHeaders, targetDetails, {
				expectedMatched: 6
			}),
		/berbeda/
	);
});

test('applyLegacyImportChunks atomik pada konflik, idempoten pada retry, dan memulihkan timeout pasca-commit', async () => {
	const snapshot = makeSnapshot();
	const { plans, dailyDelta, totals } = buildLegacyTransactionPlans(snapshot, 'samarinda');
	assert.equal(totals.headers, 2);
	assert.equal(totals.items, 2);
	assert.equal(totals.totalQty, 3);
	assert.equal(totals.amount, 43000);
	assert.equal(totals.cashAmount, 25000);
	assert.equal(totals.nonCashAmount, 18000);
	assert.equal(dailyDelta.length, 1);
	assert.equal(dailyDelta[0].tanggal_penjualan, '2026-11-24');

	const { db, close } = await createTestD1(process.env.LEGACY_TEST_WORKERD === '1');
	try {
		const client = wrapLocalD1(db);
		const chunks = chunkLegacyTransactionPlans(plans, { maxTransactions: 2 });
		assert.equal(chunks.length, 1);

		// 1. Atomic rollback on conflict inside multi-transaction chunk (pre-existing h2 in buku_kas).
		await db
			.prepare(
				"INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal,metode_bayar,transaction_id,created_at,stock_policy_mode,stock_policy_revision) VALUES('conflict-pk','samarinda','2026-11-24T05:00:00.000Z','pos','in','pendapatan_usaha',18000,'non-tunai','tx-2','2026-11-24T05:00:00.000Z','tracked',0)"
			)
			.run();
		await assert.rejects(applyLegacyImportChunks(client, 'samarinda', chunks), /Konflik/);
		assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM pos_impor_supabase').first('n'), 0);
		assert.equal(
			await db.prepare('SELECT COUNT(*) AS n FROM ringkasan_penjualan_harian').first('n'),
			0
		);

		// Also verify raw D1 batch rollback if pre-check is bypassed and conflict happens on tx-2.
		await assert.rejects(client.batch(chunks[0].flatMap((p) => p.statements)));
		assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM pos_impor_supabase').first('n'), 0);
		assert.equal(
			await db.prepare("SELECT COUNT(*) AS n FROM buku_kas WHERE id='h1'").first('n'),
			0
		);

		// Clean conflicting synthetic row, then apply cleanly.
		await db.prepare("DELETE FROM buku_kas WHERE id='conflict-pk'").run();
		const first = await applyLegacyImportChunks(client, 'samarinda', chunks);
		assert.equal(first.appliedChunks, 1);
		assert.equal(first.appliedHeaders, 2);
		assert.equal(first.skippedChunks, 0);

		// 2. Idempotent retry must skip 100% and NOT double-count daily summary!
		const second = await applyLegacyImportChunks(client, 'samarinda', chunks);
		assert.equal(second.appliedChunks, 0);
		assert.equal(second.skippedChunks, 1);
		assert.equal(second.skippedHeaders, 2);
		const summary = await db
			.prepare(
				"SELECT jumlah_transaksi, jumlah_item, penjualan_kotor, penjualan_tunai, penjualan_nontunai FROM ringkasan_penjualan_harian WHERE cabang_id='samarinda' AND tanggal_penjualan='2026-11-24'"
			)
			.first();
		assert.deepEqual(
			{ ...summary },
			{
				jumlah_transaksi: 2,
				jumlah_item: 3,
				penjualan_kotor: 43000,
				penjualan_tunai: 25000,
				penjualan_nontunai: 18000
			}
		);
		// Imported session must NOT become an active shift.
		assert.equal(
			await db.prepare('SELECT COUNT(*) AS n FROM sesi_toko WHERE is_active = 1').first('n'),
			0
		);
		// Imported transactions must be blocked from voiding by trigger.
		await assert.rejects(
			db.prepare("UPDATE buku_kas SET mutation_token='void-test' WHERE id='h1'").run(),
			/LEGACY_IMPORT_VOID_BLOCKED/
		);
	} finally {
		await close();
	}
});

test('applyLegacyImportChunks memulihkan chunk yang sukses commit sebelum timeout jaringan', async () => {
	const snapshot = makeSnapshot();
	const { plans } = buildLegacyTransactionPlans(snapshot, 'berau');
	const chunks = chunkLegacyTransactionPlans(plans, { maxTransactions: 2 });
	const { db, close } = await createTestD1(false);
	try {
		const real = wrapLocalD1(db);
		const flaky: D1RestClient = {
			query: real.query,
			async batch(statements) {
				await real.batch(statements);
				throw new Error('Permintaan D1 gagal (jaringan/timeout): socket hang up');
			}
		};
		const res = await applyLegacyImportChunks(flaky, 'berau', chunks);
		assert.equal(res.appliedChunks, 1);
		assert.equal(res.recoveredUncertainChunks, 1);
		assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM pos_impor_supabase').first('n'), 2);
	} finally {
		await close();
	}
});

test('applySingleMigrationD1 menerapkan 0056 + d1_migrations secara atomik dan idempoten', async () => {
	const sql0056 = readFileSync('drizzle/0056_pos_impor_supabase.sql', 'utf8');
	const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8'));
	const allNames: string[] = journal.entries.map((e: { tag: string }) => `${e.tag}.sql`);
	const targetIdx = allNames.indexOf('0056_pos_impor_supabase.sql');
	assert.ok(targetIdx >= 0);
	const prefix = allNames.slice(0, targetIdx);
	const afterNames = [...prefix, '0056_pos_impor_supabase.sql'];
	const executed: D1Statement[][] = [];
	let applied = false;
	const fakeClient: D1RestClient = {
		async query(sql) {
			if (sql.includes('d1_migrations')) {
				return (applied ? afterNames : prefix).map((name) => ({ name }));
			}
			if (sql.includes('foreign_key_check')) return [];
			return [];
		},
		async batch(statements) {
			executed.push(statements);
			applied = true;
			return statements.map(() => ({ results: [], success: true }));
		}
	};
	const first = await applySingleMigrationD1(fakeClient, {
		migrationName: '0056_pos_impor_supabase.sql',
		sqlText: sql0056,
		expectedPrefix: prefix
	});
	assert.equal(first.status, 'applied');
	assert.equal(executed.length, 1);
	assert.equal(executed[0].at(-1)?.sql, 'INSERT INTO d1_migrations (name) VALUES (?)');
	assert.deepEqual(executed[0].at(-1)?.params, ['0056_pos_impor_supabase.sql']);

	const second = await applySingleMigrationD1(fakeClient, {
		migrationName: '0056_pos_impor_supabase.sql',
		sqlText: sql0056,
		expectedPrefix: prefix
	});
	assert.equal(second.status, 'already_applied');
	assert.equal(executed.length, 1);
});

test('createD1RestClient mengirim payload batch terparameter dan menyensor token pada error', async () => {
	const seen: unknown[] = [];
	const client = createD1RestClient({
		accountId: 'a'.repeat(32),
		databaseId: '11111111-1111-4111-8111-111111111111',
		token: 'super-secret-cf-token',
		fetcher: async (_url, init) => {
			seen.push(JSON.parse(String(init?.body)));
			return Response.json({
				success: true,
				result: [
					{ success: true, results: [{ ok: 1 }] },
					{ success: true, results: [] }
				]
			});
		}
	});
	const res = await client.batch([{ sql: 'SELECT ? AS ok', params: [1] }, { sql: 'SELECT 2' }]);
	assert.equal(res.length, 2);
	assert.deepEqual(seen[0], {
		batch: [{ sql: 'SELECT ? AS ok', params: [1] }, { sql: 'SELECT 2' }]
	});

	const failingClient = createD1RestClient({
		accountId: 'a'.repeat(32),
		databaseId: '11111111-1111-4111-8111-111111111111',
		token: 'super-secret-cf-token',
		fetcher: async () => {
			throw new Error('leak super-secret-cf-token');
		}
	});
	await assert.rejects(
		failingClient.query('SELECT 1'),
		(e: Error) => !e.message.includes('super-secret-cf-token') && e.message.includes('[REDACTED]')
	);
});
