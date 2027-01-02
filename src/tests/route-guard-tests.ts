import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestD1 } from './helpers/testD1';
import { GET as listWebOrders } from '../routes/api/antrean/web/+server';
import { POST as reviewGroup } from '../routes/api/antrean/web/[id]/tinjau/+server';
import { POST as rejectWebOrder } from '../routes/api/antrean/web/[id]/tolak/+server';
import { GET as getTax, PUT as putTax } from '../routes/api/pengaturan/pajak/+server';

const { db, close } = await createTestD1();

function event(role: string | null, body: unknown = {}) {
	const url = new URL('https://test.invalid/api/route');
	return {
		url,
		params: { id: 'ZT-ABC234' },
		request: new Request(url, { method: 'POST', body: JSON.stringify(body) }),
		locals: {
			authSession: role && {
				id: 'guard-test',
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

const status = (code: number) => (error: { status?: number }) => error.status === code;

await test('thin routes refuse anonymous callers and roles without access', async () => {
	const routes = {
		listWebOrders: [listWebOrders, 'tamu'],
		reviewGroup: [reviewGroup, 'tamu'],
		rejectWebOrder: [rejectWebOrder, 'tamu'],
		putTax: [putTax, 'kasir']
	} as const;
	for (const [name, [handler, role]] of Object.entries(routes)) {
		await assert.rejects(async () => handler(event(null)), status(401), `${name} anonymous`);
		await assert.rejects(async () => handler(event(role)), status(403), `${name} ${role}`);
	}
	await assert.rejects(async () => getTax(event(null)), status(401));
});

await test('group review accepts only a known decision', async () => {
	for (const body of [null, {}, { to: 'PAID' }, { to: ['APPROVED'] }])
		await assert.rejects(async () => reviewGroup(event('kasir', body)), status(400));
});

await test('tax settings cannot be written for another branch', async () => {
	const read = async () => (await getTax(event('kasir'))).json();
	const before = await read();
	assert.equal(before.ok, true);
	await assert.rejects(async () => putTax(event('pemilik', { branch: 'berau' })), status(403));
	assert.deepEqual(await read(), before);
});

await test('tax settings: validation, revision conflict, corrupt data and legacy clients', async () => {
	const settings = (rate: number) => ({
		isTaxEnabled: true,
		taxes: [
			{ id: 'pph_final_umkm', nama: 'PPh', tipe: 'pph_final', persentase: 0.5, isEnabled: true },
			{ id: 'pb1', nama: 'PB1', tipe: 'ppn', persentase: rate, isEnabled: true }
		]
	});
	const save = async (body: object) => (await putTax(event('pemilik', body))).json();
	const read = async () => (await getTax(event('kasir'))).json();
	const v2 = (rate: number, expected_revision?: unknown) => ({
		schema_version: 2,
		settings: settings(rate),
		expected_revision
	});

	for (const body of [{}, v2(10), v2(10, 'x'), v2(-1, 0), { config: { enabled: true, rate: 'x' } }])
		await assert.rejects(async () => save(body), status(400), JSON.stringify(body));
	assert.equal((await read()).revision, 0);

	assert.equal((await save(v2(10, 0))).revision, 1);
	await assert.rejects(async () => save(v2(5, 0)), status(409));
	assert.equal((await read()).settings.taxes[1].persentase, 10);

	// Aplikasi lama hanya mengenal satu pajak; PB1 tidak boleh ikut terhapus.
	await save({ config: { enabled: true, nama: 'PPh', rate: 0.01, threshold: 0 } });
	const after = await read();
	assert.equal(after.revision, 2);
	assert.deepEqual(
		after.settings.taxes.map((tax: { id: string; persentase: number }) => [tax.id, tax.persentase]),
		[
			['pph_final_umkm', 1],
			['pb1', 10]
		]
	);

	await db.prepare(`UPDATE pengaturan SET nilai = '{rusak' WHERE kunci = 'pajak_config'`).run();
	await assert.rejects(read, /Laporan ditahan/);
});

await close();
