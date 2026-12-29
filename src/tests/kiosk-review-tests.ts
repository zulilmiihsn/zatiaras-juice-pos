import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { D1Database, DurableObjectStorage } from '@cloudflare/workers-types';
import { branchContext } from '../lib/server/branchResolver';
import { prepareCatat } from '../lib/server/catatLedger';
import { lookupKioskReview } from '../lib/server/kiosk/kioskReview';
import { lookupKioskEntry } from '../lib/server/kiosk/kioskSale';

const branch = branchContext('berau');
const entry = {
	id: 'catat-1',
	id_sesi_toko: 'shift-1',
	sumber: 'catat',
	tipe: 'out',
	nominal: 5000,
	deskripsi: 'Es batu',
	jenis: 'beban_usaha',
	metode_bayar: 'tunai',
	waktu: '2026-12-01T03:00:00.000Z'
};
const actor = { userId: 'kasir-1', username: 'kasir', role: 'kasir' } as const;
const command = prepareCatat(branch, actor, entry);

/** Only `get` exists, so any attempted write fails the test. */
function lookup(
	journal: Record<string, unknown>,
	userId = 'kasir-1',
	input: object = entry,
	row: unknown = null
) {
	const storage = { get: async (key: string) => journal[key] };
	const statement = { bind: () => statement, first: async () => row };
	const db = { prepare: () => statement };
	return lookupKioskReview(
		storage as unknown as Pick<DurableObjectStorage, 'get'>,
		() => db as unknown as D1Database,
		branch,
		userId,
		{ entry: input }
	);
}

const open = { 'shift:active': { id: 'shift-1' } };
const journaled = { ...open, 'shift:catat:catat-1': { ...command, sequence: 4 } };

test('Catat tercatat dibedakan dari proyeksi yang tertunda', async () => {
	assert.deepEqual(await lookup({ ...journaled, 'projection:ack': 3 }), {
		status: 'recorded',
		entryId: entry.id,
		pendingSync: true
	});
	assert.deepEqual(await lookup({ ...journaled, 'projection:ack': 4 }), {
		status: 'recorded',
		entryId: entry.id,
		pendingSync: false
	});
});

test('Isi atau kasir berbeda menjadi konflik, bukan bukti tercatat', async () => {
	assert.equal((await lookup(journaled, 'kasir-2')).status, 'conflict');
	assert.equal(
		(await lookup(journaled, 'kasir-1', { ...entry, nominal: 6000 })).status,
		'conflict'
	);
	assert.equal((await lookup(open, 'kasir-1', entry, { id: null })).status, 'conflict');
});

test('Catat lama di D1 diakui dan ketiadaan menyertakan status shift', async () => {
	const row = { ...command.entry, request_fingerprint: command.fingerprint };
	assert.deepEqual(await lookup(open, 'kasir-1', entry, row), {
		status: 'recorded',
		entryId: entry.id,
		pendingSync: false
	});
	assert.deepEqual(await lookup(open), { status: 'absent', shiftActive: true });
	assert.deepEqual(await lookup({ 'shift:active': null }), {
		status: 'absent',
		shiftActive: false
	});
});

test('Rute tinjauan hanya memanggil lookup dan tidak menebak hasil yang gagal', async () => {
	const paths: string[] = [];
	let reply: () => Response = () =>
		Response.json({ ok: true, status: 'absent', shiftActive: true });
	const hub = {
		idFromName: (name: string) => name,
		get: () => ({
			fetch: async (request: Request) => {
				paths.push(new URL(request.url).pathname);
				return reply();
			}
		})
	};
	const run = (query: unknown) =>
		lookupKioskEntry(
			{ env: { REALTIME_HUB: hub } } as unknown as App.Platform,
			{ get: () => '11111111-1111-4111-8111-111111111111' },
			{ branch: 'berau', sid: 'sid' } as unknown as Parameters<typeof lookupKioskEntry>[2],
			query,
			'kasir-1'
		);
	const sale = {
		id: 'sale-0001',
		shiftId: 'shift-1',
		payment: 'tunai',
		cash: 10000,
		lines: [{ productId: 'juice', qty: 1, unitPrice: 10000, portion: 'reguler', addOnIds: [] }]
	};
	assert.deepEqual(await run({ sale }), { status: 'absent', shiftActive: true });
	assert.deepEqual(await run({ entry }), { status: 'absent', shiftActive: true });
	for (const query of [null, {}, { sale, entry }, { sale: { ...sale, lines: [] } }])
		await assert.rejects(run(query), { status: 400 });
	assert.deepEqual(paths, ['/device/review', '/device/review']);
	reply = () => Response.json({ ok: true, status: 'recorded' });
	await assert.rejects(run({ sale }), { status: 503 });
	const recorded = { status: 'recorded', entryId: entry.id, pendingSync: false };
	reply = () => Response.json({ ok: true, ...recorded });
	assert.deepEqual(await run({ entry }), recorded);
	for (const invalid of [{ entryId: null }, { entryId: 'catat-2' }, { pendingSync: null }]) {
		reply = () => Response.json({ ok: true, ...recorded, ...invalid });
		await assert.rejects(run({ entry }), { status: 503 });
	}
	reply = () => new Response(null, { status: 404 });
	await assert.rejects(run({ sale }), { status: 503 });
	reply = () => new Response(null, { status: 401 });
	await assert.rejects(run({ sale }), { status: 401 });
});
