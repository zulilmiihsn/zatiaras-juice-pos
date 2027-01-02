import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestD1 } from './helpers/testD1';
import { POST as postCacheMetrics } from '../routes/api/cache-metrics/+server';
import { GET, PUT } from '../routes/api/hpp-settings/+server';
import { POST as postSecurityEvent } from '../routes/api/security-events/+server';

const { db, close } = await createTestD1();

function event(method: string, body?: unknown, role = 'pemilik') {
	const url = new URL('https://test.invalid/api/hpp-settings');
	return {
		url,
		request: new Request(url, {
			method,
			headers: { 'Content-Type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body)
		}),
		getClientAddress: () => '127.0.0.1',
		locals: {
			authSession: {
				id: 'hpp-test',
				userId: 'u-1',
				username: role,
				role,
				branch: 'samarinda',
				createdAt: 0,
				expiresAt: Date.now() + 60_000,
				unlockedPages: [],
				unlockExpiresAt: 0
			}
		},
		platform: { env: { DB_SAMARINDA_GROUP: db } }
	} as never;
}

const stored = async () => (await GET(event('GET'))).json();

await test('owner saves one settings row per branch and later saves replace it', async () => {
	await PUT(event('PUT', { payload: { gaji_bulanan: 6_000_000, target_item_bulanan: 1500 } }));
	await PUT(
		event('PUT', { payload: [{ gaji_bulanan: 7_000_000, rincian_biaya: [{ nama: 'Gaji' }] }] })
	);
	const rows = await stored();
	assert.equal(rows.length, 1);
	assert.equal(rows[0].id, 'samarinda:default');
	assert.equal(rows[0].gaji_bulanan, 7_000_000);
	assert.equal(rows[0].target_item_bulanan, 1000);
	assert.equal(rows[0].rincian_biaya, '[{"nama":"Gaji"}]');
});

await test('cashier cannot change costs and bad numbers never reach the database', async () => {
	const before = await stored();
	await assert.rejects(async () => PUT(event('PUT', { payload: { gaji_bulanan: 1 } }, 'kasir')), {
		status: 403
	});
	for (const payload of [
		null,
		[],
		[null],
		'x',
		{ gaji_bulanan: -1 },
		{ sewa_bulanan: 'abc' },
		{ target_item_bulanan: 'abc' }
	])
		await assert.rejects(
			async () => PUT(event('PUT', { payload })),
			{ status: 400 },
			JSON.stringify(payload)
		);
	assert.deepEqual(await stored(), before);
});

await test('telemetry routes answer 400 to a JSON null body', async () => {
	assert.equal((await postCacheMetrics(event('POST', null))).status, 400);
	assert.equal((await postSecurityEvent(event('POST', null))).status, 400);
});

await close();
