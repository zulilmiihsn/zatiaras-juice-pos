import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GET, POST } from '../routes/api/pos/kiosk/replacement/+server';
import { isPublicApiRequest } from '../lib/server/apiAuthPolicy';
import { isCsrfProtectedRequest } from '../lib/server/csrfPolicy';
const path = '/api/pos/kiosk/replacement';
const sample = {
	cashierId: 'kasir-a',
	sale: { id: 'original' },
	corrected: { id: 'corrected' },
	reason: 'Pembetulan harga'
};
function event(role: string, body: unknown = sample, branch = 'samarinda', coordinated = true) {
	const url = new URL('https://pos.test' + path + '?branch=' + branch);
	const db = {
		prepare: (sql: string) => ({
			bind: (id: string) => {
				assert.equal(id, 'samarinda');
				return {
					first: async () =>
						sql.includes('kiosk_shift_cutover') && coordinated ? { active: 1 } : null
				};
			}
		})
	};
	return {
		platform: { env: { DB_SAMARINDA_GROUP: db } },
		locals: { authSession: role ? { role, userId: 'owner-a', branch: 'samarinda' } : null },
		url,
		request: new Request(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		})
	} as never;
}
test('koreksi hanya untuk pemilik cabang melalui sesi dan CSRF aktif', async () => {
	assert.equal(isCsrfProtectedRequest(path, 'POST'), true);
	for (const method of ['GET', 'POST']) assert.equal(isPublicApiRequest(path, method), false);
	for (const call of [GET, POST]) {
		await assert.rejects(async () => call(event('')), { status: 401 });
		for (const role of ['admin', 'kasir'])
			await assert.rejects(async () => call(event(role)), { status: 403 });
		await assert.rejects(async () => call(event('pemilik', sample, 'berau')), { status: 403 });
		await assert.rejects(async () => call(event('pemilik', sample, 'samarinda', false)), {
			status: 409
		});
	}
});
test('kasir luar cabang, alasan kosong dan identitas pemilik dari klien tidak bisa dipakai', async () => {
	for (const body of [
		null,
		{},
		{ ...sample, actorId: 'owner-fake' },
		{ ...sample, reason: '   ' },
		{ ...sample, cashierId: '' }
	])
		await assert.rejects(async () => POST(event('pemilik', body)), { status: 400 });
	await assert.rejects(async () => POST(event('pemilik')), { status: 404 });
});
