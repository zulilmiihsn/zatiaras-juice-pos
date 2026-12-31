import assert from 'node:assert/strict';
import { POST, PATCH } from '../routes/api/pengaturan/+server';
import { isCsrfProtectedRequest } from '../lib/server/csrfPolicy';
import { branchContext } from '../lib/server/branchResolver';
import {
	getPengaturanForBranch,
	insertPengaturanRowsForBranch,
	updatePengaturanRowForBranch
} from '../lib/server/services/pengaturanService';
import { createTestD1 } from './helpers/testD1';

// Cabang tanpa baris pengaturan utama (mis. cabang baru): halaman Pengaturan Printer
// mengirim insert tanpa id. Server wajib membuat id agar detail struk tersimpan.
const branch = branchContext('samarinda');
const session = {
	id: 's-owner',
	userId: 'user-owner',
	username: 'pemilik',
	role: 'pemilik' as const,
	branch: 'samarinda' as const,
	createdAt: 0,
	expiresAt: Date.now() + 60_000,
	unlockedPages: [] as string[],
	unlockExpiresAt: 0
};

{
	const { db, close } = await createTestD1();
	try {
		const platform = { env: { DB_SAMARINDA_GROUP: db } } as never;
		const result = await insertPengaturanRowsForBranch(platform, branch, session as never, [
			{ nama_toko: 'Zatiaras Berau', alamat: 'Jl. Pemuda', telepon: '', instagram: '', ucapan: '' }
		]);
		const newId = (result.data[0] as { id?: string }).id;
		assert.ok(newId, 'insert harus mengembalikan id yang dibuat server');

		const [row] = await getPengaturanForBranch(platform, branch);
		assert.equal(row?.id, newId);
		assert.equal(row?.nama_toko, 'Zatiaras Berau');
		assert.equal(row?.kunci, null);

		// Simpan berikutnya memakai id itu lewat PATCH.
		await updatePengaturanRowForBranch(platform, branch, session as never, newId!, {
			alamat: 'Jl. Ahmad Yani'
		});
		const [updated] = await getPengaturanForBranch(platform, branch);
		assert.equal(updated?.alamat, 'Jl. Ahmad Yani');

		// id dari klien tidak dipakai; satu baris utama per cabang tetap dijaga index unik.
		await assert.rejects(
			insertPengaturanRowsForBranch(platform, branch, session as never, [
				{ id: 'dari-klien', nama_toko: 'Duplikat' }
			]),
			(err: unknown) => (err as { status?: number }).status === 409
		);
	} finally {
		await close();
	}
}

{
	const { db, close } = await createTestD1();
	try {
		const platform = { env: { DB_SAMARINDA_GROUP: db } } as never;
		const cashier = { ...session, userId: 'staff-1', username: 'kasir-samarinda', role: 'kasir' };
		const path = '/api/pengaturan';
		const call = async (
			method: 'POST' | 'PATCH',
			body: unknown,
			actor: typeof cashier | null = cashier,
			suffix = ''
		) => {
			const url = new URL('https://test.invalid' + path + suffix);
			const request = new Request(url, {
				method,
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			});
			return (method === 'POST' ? POST : PATCH)({
				platform,
				url,
				locals: { authSession: actor },
				request
			} as never);
		};
		const rejected = (result: Promise<Response>, status: number) =>
			assert.rejects(result, (cause: unknown) => (cause as { status?: number }).status === status);
		const payload = {
			nama_toko: 'Zatiaras',
			alamat: 'Jl. Merdeka',
			telepon: '',
			instagram: '',
			ucapan: 'Terima kasih'
		};
		const audit = async () =>
			(
				await db
					.prepare(
						"SELECT action,actor_user_id,actor_role,entity_id,metadata FROM audit_logs WHERE cabang_id=? AND entity_type='pengaturan'"
					)
					.bind(branch)
					.all()
			).results;
		for (const method of ['POST', 'PATCH'] as const) {
			assert.equal(isCsrfProtectedRequest(path, method), true);
			await rejected(call(method, { payload }, null), 401);
			await rejected(call(method, { payload }, { ...cashier, role: 'tamu' }), 403);
		}
		const created = await call('POST', { payload: [payload] });
		const { data } = (await created.json()) as { data: Array<{ id: string }> };
		const id = data[0].id;
		assert.ok(id);
		const where = { id };
		const edit = { where, payload: { alamat: 'Jl. Baru' }, branch };
		await call('PATCH', edit);
		const [updated] = await getPengaturanForBranch(platform, branch);
		assert.equal(updated.alamat, 'Jl. Baru');
		assert.equal(updated.nama_toko, payload.nama_toko);
		const logs = await audit();
		assert.equal(logs.length, 2);
		assert.ok(
			logs.every(
				(row) =>
					row.actor_user_id === cashier.userId && row.actor_role === 'kasir' && row.entity_id === id
			)
		);
		const update = logs.find((row) => row.action === 'pengaturan.update');
		assert.deepEqual(JSON.parse(String(update?.metadata)).fields, ['alamat']);
		assert.ok(!JSON.stringify(logs).includes('Jl. Baru'));
		await rejected(call('POST', { payload }), 409);
		await rejected(call('POST', { payload: [payload, payload] }), 400);
		await rejected(call('POST', { payload: { alamat: 'Tanpa nama' } }), 400);
		await rejected(call('PATCH', { ...edit, branch: 'balikpapan' }), 403);
		await rejected(call('PATCH', edit, cashier, '?branch=berau'), 403);
		await rejected(call('PATCH', { ...edit, where: { id, cabang_id: 'berau' } }), 400);
		await rejected(call('PATCH', { ...edit, where: { id: [id] } }), 400);
		await rejected(call('PATCH', { ...edit, where: { id: 'missing' } }), 404);
		await db
			.prepare(
				"INSERT INTO pengaturan (id,cabang_id,kunci) VALUES ('other','berau',NULL),('tax','samarinda','pajak_config')"
			)
			.run();
		for (const id of ['other', 'tax'])
			await rejected(call('PATCH', { ...edit, where: { id } }), 404);
		await rejected(call('PATCH', { ...edit, expected: { telepon: 'x' } }), 400);
		await rejected(call('PATCH', { ...edit, expected: { halaman_terkunci: 'x' } }), 403);
		for (const field of [
			'halaman_terkunci',
			'pin',
			'pin_hash',
			'kunci',
			'nilai',
			'pajak_config',
			'id',
			'cabang_id',
			'unexpected',
			'__proto__'
		]) {
			for (const method of ['POST', 'PATCH'] as const) {
				await rejected(
					call(method, {
						...(method === 'PATCH' ? { where } : {}),
						payload: { ...payload, [field]: 'x' }
					}),
					403
				);
			}
		}
		for (const bad of [
			{ nama_toko: '   ' },
			{ telepon: 'x'.repeat(21) },
			{ alamat: '\u001b@' },
			{ ucapan: 'x\u0000' },
			{ instagram: 4 },
			{},
			[],
			['x']
		]) {
			await rejected(call('PATCH', { where, payload: bad }), 400);
		}
		assert.equal((await audit()).length, 2);
		const attempts = await Promise.allSettled(
			['Oleh A', 'Oleh B'].map((alamat) =>
				call('PATCH', { where, payload: { alamat }, expected: { alamat: 'Jl. Baru' } })
			)
		);
		assert.equal(attempts.filter((r) => r.status === 'fulfilled').length, 1);
		assert.ok(attempts.some((r) => r.status === 'rejected' && r.reason.status === 409));
		assert.equal((await audit()).length, 3);
		const [before] = await getPengaturanForBranch(platform, branch);
		await db.prepare('DROP TABLE audit_log_outbox').run();
		await assert.rejects(call('PATCH', edit));
		assert.equal((await getPengaturanForBranch(platform, branch))[0].alamat, before.alamat);
	} finally {
		await close();
	}
}

console.log('pengaturan-service-tests: ok');
