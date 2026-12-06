import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { auditLegacyHeaders } from '../lib/server/legacyMigrationAudit.ts';

const opts = {
	branch: 'berau' as const,
	project: 'ljwgusovgbjgksywiisf',
	account: 'd4eed39e0b9f2c724077dd2a80918c76',
	database: 'f55d8d8c-532e-4503-9869-54d79f78c183',
	supabaseToken: 'test-supabase-token',
	cloudflareToken: 'test-cloudflare-token'
};

test('audit hanya membaca dan mengelompokkan header dengan target cabang', async () => {
	const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
	const fakeFetch: typeof fetch = async (input, init) => {
		const url = String(input);
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		calls.push({ url, body });
		assert.equal(init?.method, 'POST');
		if (url.includes('supabase.com')) {
			assert.equal(body.read_only, true);
			return Response.json([
				{
					id: 'id-1',
					transaction_id: 'tx-1',
					amount: '12000',
					waktu: '2026-11-14T01:00:00.000000Z',
					total_rows: 1
				}
			]);
		}
		assert.match(String(body.sql), /cabang_id = 'berau'/);
		return Response.json({
			success: true,
			result: [
				{
					results: [
						{
							id: 'id-1',
							transaction_id: 'tx-1',
							nominal: 12000,
							waktu: '2026-11-14T01:00:00Z',
							total_rows: 1
						}
					]
				}
			]
		});
	};
	assert.deepEqual(await auditLegacyHeaders(opts, fakeFetch), {
		matched: 1,
		unmatched: 0,
		conflicts: 0,
		excluded: 0
	});
	assert.equal(calls.length, 2);
	assert.doesNotMatch(JSON.stringify(calls), /test-(supabase|cloudflare)-token/);
});

test('menolak kesalahan API tanpa membocorkan respons atau token', async () => {
	const fakeFetch: typeof fetch = async () => new Response('test-supabase-token', { status: 403 });
	await assert.rejects(
		auditLegacyHeaders(opts, fakeFetch),
		(e: Error) => !e.message.includes('test-supabase-token') && /403/.test(e.message)
	);
});

test('menolak nominal pecahan dan identitas target yang tidak valid', async () => {
	const fakeFetch: typeof fetch = async () =>
		Response.json([
			{
				id: 'one',
				transaction_id: 'tx',
				amount: '12.5',
				waktu: '2026-11-14T01:00:00Z',
				total_rows: 1
			}
		]);
	await assert.rejects(auditLegacyHeaders(opts, fakeFetch), /nominal/i);
	await assert.rejects(
		auditLegacyHeaders({ ...opts, account: '../unexpected' }, fakeFetch),
		/identitas/i
	);
});

const row = {
	id: "id'quoted",
	transaction_id: 'tx',
	amount: '1000',
	waktu: '2026-11-14T00:00:00Z',
	total_rows: 1
};

test('menolak respons sumber atau target yang terpotong dan mengutip nilai SQL', async () => {
	const incompleteSource: typeof fetch = async () => Response.json([{ ...row, total_rows: 2 }]);
	await assert.rejects(auditLegacyHeaders(opts, incompleteSource), /tidak lengkap/);
	const incompleteTarget: typeof fetch = async (url, init) => {
		if (String(url).includes('supabase')) return Response.json([row]);
		const sql = (JSON.parse(String(init?.body)) as { sql: string }).sql;
		assert.match(sql, /id''quoted/);
		return Response.json({
			success: true,
			result: [
				{
					results: [
						{
							id: "id'quoted",
							transaction_id: 'tx',
							nominal: 1000,
							waktu: row.waktu,
							total_rows: 2
						}
					]
				}
			]
		});
	};
	await assert.rejects(auditLegacyHeaders(opts, incompleteTarget), /tidak lengkap/);
});
