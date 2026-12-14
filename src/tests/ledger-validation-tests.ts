import assert from 'node:assert/strict';
import { test } from 'node:test';
import { POST, PATCH } from '../routes/api/buku-kas/+server';
import { createTestD1 } from './helpers/testD1';
import { normalizeCost } from '$lib/utils/currency';
import { branchContext } from '$lib/server/branchResolver';
import { insertBukuKasRowsForBranch } from '$lib/server/services/bukuKasService';
import {
	LedgerValidationError,
	validateLedgerNominal,
	validateManualLedgerPatch,
	validateManualLedgerRows
} from '$lib/server/ledgerValidation';

function validRow(overrides: Record<string, unknown> = {}) {
	return {
		tipe: 'in',
		jenis: 'pendapatan_usaha',
		sumber: 'catat',
		nominal: 100000,
		waktu: '2026-10-05T00:00:00.000Z',
		metode_bayar: 'tunai',
		deskripsi: 'Setoran modal',
		...overrides
	};
}

function rejects(_fn: () => unknown, _pattern: RegExp) {
	assert.throws(
		_fn,
		(e: unknown) =>
			e instanceof LedgerValidationError && e.status === 400 && _pattern.test(e.message)
	);
}

// Nominal invalid ditolak — tidak pernah dikoersi menjadi 0.
rejects(() => validateManualLedgerRows([validRow({ nominal: 'not-a-number' })]), /Nominal/);
rejects(() => validateManualLedgerRows([validRow({ nominal: -5000 })]), /negatif/);
rejects(() => validateManualLedgerRows([validRow({ nominal: Number.NaN })]), /Nominal/);
rejects(() => validateManualLedgerRows([validRow({ nominal: Infinity })]), /Nominal/);
rejects(() => validateManualLedgerRows([validRow({ nominal: undefined })]), /Nominal/);

// JSON garbage tidak boleh menjadi uang melalui Number(value), termasuk pada PATCH.
for (const nominal of [true, false, '   ', '\t\n', [], [1000], {}, '0x10', 'Infinity', null]) {
	rejects(() => validateLedgerNominal(nominal), /Nominal/);
	rejects(() => validateManualLedgerRows([validRow(), validRow({ nominal })]), /Nominal/);
	rejects(
		() => validateManualLedgerPatch({ nominal }, { tipe: 'in', jenis: 'pendapatan_usaha' }),
		/Nominal/
	);
}
// Jangan mengeksekusi coercion hook dari object tak tepercaya.
rejects(
	() =>
		validateLedgerNominal({ valueOf: () => assert.fail('Object nominal tidak boleh dikoersi') }),
	/Nominal/
);

// Seluruh batch divalidasi sebelum tulis: baris invalid di akhir menolak semua.
rejects(() => validateManualLedgerRows([validRow(), validRow({ nominal: 'rusak' })]), /Nominal/);

// Desimal rupiah tidak tersimpan mentah: dibulatkan ke integer.
const rounded = validateManualLedgerRows([validRow({ nominal: 100000.123456 })]);
assert.equal(rounded[0].nominal, 100000);
assert.equal(validateLedgerNominal('25000'), 25000);
assert.equal(validateLedgerNominal(' 25000.6 '), 25001);
assert.equal(validateLedgerNominal('1e3'), 1000);
assert.equal(validateLedgerNominal(0), 0);
assert.equal(validateLedgerNominal(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
rejects(() => validateLedgerNominal(Number.MAX_SAFE_INTEGER + 1), /batas aman/);

// Domain enum ditolak.
rejects(() => validateManualLedgerRows([validRow({ tipe: 'credit' })]), /Tipe/);
rejects(() => validateManualLedgerRows([validRow({ jenis: 'modal' })]), /Jenis/);
rejects(() => validateManualLedgerRows([validRow({ sumber: 'lain' })]), /Sumber/);
rejects(() => validateManualLedgerRows([validRow({ metode_bayar: 'transfer' })]), /Metode/);
rejects(() => validateManualLedgerRows([validRow({ waktu: 'not-a-date' })]), /Waktu/);
rejects(() => validateManualLedgerRows([validRow({ deskripsi: '   ' })]), /Deskripsi/);

// Pairing tipe/jenis: modal bukan usaha, prive bukan beban.
rejects(
	() => validateManualLedgerRows([validRow({ tipe: 'in', jenis: 'beban_usaha' })]),
	/tidak cocok/
);
rejects(
	() => validateManualLedgerRows([validRow({ tipe: 'out', jenis: 'pendapatan_usaha' })]),
	/tidak cocok/
);

// Jalur sah: catat + kulakan stok, qris dinormalisasi non-tunai.
const ok = validateManualLedgerRows([
	validRow(),
	validRow({
		tipe: 'out',
		jenis: 'beban_usaha',
		sumber: 'stok',
		nominal: 20000,
		metode_bayar: 'qris',
		deskripsi: 'Kulakan gula'
	})
]);
assert.equal(ok.length, 2);
assert.equal(ok[1].nominal, 20000);
assert.equal(ok[1].metode_bayar, 'non-tunai');

// PATCH parsial: nominal/waktu divalidasi, pairing dicek lawan nilai kini.
const patched = validateManualLedgerPatch(
	{ nominal: 75000.6 },
	{ tipe: 'out', jenis: 'beban_usaha' }
);
assert.equal(patched.nominal, 75001);
assert.throws(
	() =>
		validateManualLedgerPatch({ jenis: 'pendapatan_usaha' }, { tipe: 'out', jenis: 'beban_usaha' }),
	(e: unknown) => e instanceof LedgerValidationError
);
assert.throws(
	() => validateManualLedgerPatch({ sumber: 'pos' }, { tipe: 'in', jenis: 'pendapatan_usaha' }),
	(e: unknown) => e instanceof LedgerValidationError
);

// Range/sign must be checked on a decimal string before IEEE-754 can hide its violation.
await test('decimal string range/sign cannot round invalid source into a valid boundary', () => {
	for (const nominal of ['-1e-999', '-0.0000000000000000001e-999'])
		rejects(() => validateLedgerNominal(nominal), /negatif/);
	for (const nominal of ['9007199254740991.1', '9.0071992547409911e15'])
		rejects(() => validateLedgerNominal(nominal), /batas aman/);
	for (const nominal of ['9007199254740991', '9.007199254740991e15'])
		assert.equal(validateLedgerNominal(nominal), Number.MAX_SAFE_INTEGER);
	assert.equal(validateLedgerNominal('-0e99'), 0);
	assert.equal(normalizeCost(6000.0625), 6000.0625);
});

await test('manual ledger only accepts manual columns (no mass assignment of server columns)', () => {
	const [row] = validateManualLedgerRows([
		{
			id: 'm-1',
			tipe: 'out',
			jenis: 'beban_usaha',
			sumber: 'catat',
			nominal: 5000,
			waktu: '2026-10-14T01:00:00.000Z',
			metode_bayar: 'tunai',
			deskripsi: 'Es batu',
			id_sesi_toko: 'sesi-1',
			transaction_id: 'ai-manual-1',
			nomor_harian: 7,
			preparation_state: 'done',
			restored_from_archive: 1,
			idempotency_key: 'pos-key',
			receipt_snapshot: '{}'
		}
	]);
	assert.equal(row.id_sesi_toko, 'sesi-1');
	assert.equal(row.transaction_id, 'ai-manual-1');
	for (const column of [
		'nomor_harian',
		'preparation_state',
		'restored_from_archive',
		'idempotency_key',
		'receipt_snapshot'
	])
		assert.equal(Object.hasOwn(row, column), false, column);

	const patch = validateManualLedgerPatch(
		{ nominal: 6000, idempotency_key: 'x', stock_policy_mode: 'ignored' },
		{ tipe: 'out', jenis: 'beban_usaha' }
	);
	assert.deepEqual(Object.keys(patch), ['nominal']);
});

const { db, close } = await createTestD1();
const platform = {
	env: { DB_SAMARINDA_GROUP: db, DB_BALIKPAPAN_GROUP: db, DB_BERAU_GROUP: db }
} as unknown as App.Platform;
const session = {
	id: 'samarinda:ledger-validation-owner',
	branch: 'samarinda',
	userId: 'ledger-validation-owner',
	username: 'owner',
	role: 'pemilik',
	expiresAt: 4102444800000
};
const hasStatus = (expected: number) => (error: unknown) =>
	Boolean(error && typeof error === 'object' && 'status' in error && error.status === expected);
async function snapshot() {
	const values: Record<string, unknown> = {};
	for (const table of ['buku_kas', 'audit_logs', 'audit_log_outbox', 'ringkasan_penjualan_harian'])
		values[table] = (await db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()).results;
	return JSON.parse(JSON.stringify(values));
}
async function write(method: 'POST' | 'PATCH', body: unknown, role: string | null = 'pemilik') {
	const handler = method === 'POST' ? POST : PATCH;
	return handler({
		request: new Request('http://owned.invalid/api/buku-kas', {
			method,
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		}),
		platform,
		locals: { authSession: role === null ? null : { ...session, role } }
	} as unknown as Parameters<typeof POST>[0]);
}
try {
	await test('Catat shift: satu ID mengikat isi asli, termasuk setelah shift ditutup', async () => {
		const shift = 'catat-direct-1';
		const row = validRow({
			id: 'catat-direct-row',
			id_sesi_toko: shift,
			queued_catat_user_id: session.userId,
			nominal: 7500,
			tipe: 'out',
			jenis: 'beban_usaha'
		});
		await db
			.prepare(
				"INSERT INTO sesi_toko(id,cabang_id,kas_awal,waktu_buka,is_active) VALUES (?,'samarinda',100000,?,1)"
			)
			.bind(shift, row.waktu)
			.run();
		const writeRow = (patch: Record<string, unknown> = {}) =>
			write('POST', { payload: { ...row, ...patch } });
		try {
			await assert.rejects(writeRow({ queued_catat_user_id: 'different' }), hasStatus(403));
			await assert.rejects(writeRow({ expected_catat_user_id: 'different' }), hasStatus(403));
			await assert.rejects(writeRow({ branch: 'berau' }), hasStatus(403));
			const replies = await Promise.all([writeRow(), writeRow()]);
			const bodies = await Promise.all(replies.map((r) => r.json()));
			assert.equal(bodies.filter((reply) => reply.duplicate).length, 1);
			const committed = await snapshot();
			for (const change of [
				{ nominal: 8500 },
				{ metode_bayar: 'non-tunai' },
				{ deskripsi: 'Tidak sama' },
				{ id_sesi_toko: 'shift-lain' },
				{ waktu: '2026-10-05T00:00:01.000Z' }
			]) {
				await assert.rejects(writeRow(change), hasStatus(409));
			}
			assert.deepEqual(await snapshot(), committed);
			// A later approved correction must not be undone by an old network retry.
			await write('PATCH', {
				where: { id: 'catat-direct-row' },
				payload: { revision: 0, nominal: 7900 }
			});
			assert.equal((await (await writeRow()).json()).duplicate, true);
			await assert.rejects(writeRow({ nominal: 7900 }), hasStatus(409));
			assert.equal(
				(
					await db
						.prepare(
							"SELECT nominal FROM buku_kas WHERE cabang_id='samarinda' AND id='catat-direct-row'"
						)
						.first<{ nominal: number }>()
				)?.nominal,
				7900
			);
		} finally {
			await db
				.prepare("UPDATE sesi_toko SET is_active=0 WHERE cabang_id='samarinda' AND id=?")
				.bind(shift)
				.run();
		}
		assert.equal((await (await writeRow()).json()).duplicate, true);
		await assert.rejects(writeRow({ id: 'catat-after-close' }), hasStatus(409));
		await assert.rejects(
			write('POST', { payload: validRow({ id: 'catat-live-after-close', id_sesi_toko: shift }) }),
			hasStatus(409)
		);
	});
	await test('Catat kios: perilaku online dan antrean mengikuti koordinator meski D1 tertinggal', async () => {
		const branch = branchContext('samarinda');
		const shift = 'catat-managed-active';
		const row = validRow({ id: 'catat-managed-row', id_sesi_toko: shift, cabang_id: branch });
		await db.prepare('INSERT INTO kiosk_shift_cutover (cabang_id) VALUES (?)').bind(branch).run();
		try {
			await db
				.prepare(
					'INSERT INTO sesi_toko(id,cabang_id,kas_awal,waktu_buka,is_active,kiosk_managed) VALUES (?,?,0,?,1,1)'
				)
				.bind(shift, branch, row.waktu)
				.run();
			let attempts = 0;
			const respond = async (request: Request) => {
				attempts++;
				assert.equal(new URL(request.url).pathname, '/ledger/catat');
				const envelope = (await request.json()) as {
					branch: string;
					input: { actor: Record<string, unknown>; entry: Record<string, unknown> };
				};
				assert.equal(envelope.branch, branch);
				assert.deepEqual(envelope.input.actor, {
					userId: session.userId,
					username: session.username,
					role: session.role
				});
				assert.equal(envelope.input.entry.id_sesi_toko, shift);
				assert.equal('queued_catat_user_id' in envelope.input.entry, false);
				return attempts <= 2
					? Response.json({ message: 'Shift sudah ditutup' }, { status: 409 })
					: Response.json({ ok: true, duplicate: false, pending_sync: true });
			};
			const hub = {
				idFromName: (name: string) => name,
				get: (name: string) => {
					assert.equal(name, 'cashier:samarinda');
					return { fetch: respond };
				}
			};
			const connected = { env: { ...platform.env, REALTIME_HUB: hub } } as unknown as App.Platform;
			const send = (p: App.Platform, queued: boolean) =>
				insertBukuKasRowsForBranch(
					p,
					branch,
					session as App.Locals['authSession'],
					[{ ...row, ...(queued ? { queued_catat_user_id: session.userId } : {}) }],
					queued
				);
			const before = await snapshot();
			await assert.rejects(send(platform, false), hasStatus(503));
			await assert.rejects(send(connected, false), hasStatus(409));
			await assert.rejects(send(connected, true), hasStatus(409));
			const accepted = await send(connected, true);
			assert.ok('pending_sync' in accepted && accepted.pending_sync);
			assert.equal(attempts, 3);
			assert.deepEqual(await snapshot(), before, 'No second, direct D1 ledger write');
		} finally {
			await db
				.prepare('DELETE FROM sesi_toko WHERE cabang_id=? AND id=?')
				.bind(branch, shift)
				.run();
			await db.prepare('DELETE FROM kiosk_shift_cutover WHERE cabang_id=?').bind(branch).run();
		}
	});
	await test('POST malformed/null row at batch tail is400, not500, without any ledger/effect write', async () => {
		for (const payload of [[validRow({ id: 'shape-head' }), null], [[]], [true], 'garbage']) {
			const before = await snapshot();
			await assert.rejects(write('POST', { payload }), hasStatus(400));
			assert.deepEqual(await snapshot(), before);
		}
	});
	await test('known conflicting row branch rejects whole POST/PATCH; absent legacy metadata remains allowed', async () => {
		const before = await snapshot();
		for (const field of ['cabang_id', 'branch']) {
			await assert.rejects(
				write('POST', {
					branch: 'samarinda',
					payload: [
						validRow({ id: 'scope-head' }),
						validRow({ id: 'scope-tail', [field]: 'berau' })
					]
				}),
				hasStatus(403)
			);
		}
		assert.deepEqual(await snapshot(), before);
	});
	await test('all invalid monetary/domain inputs reject the complete HTTP handler batch', async () => {
		const invalid: Record<string, unknown>[] = [
			...[
				null,
				true,
				false,
				[],
				[1000],
				{},
				'',
				' ',
				'not-a-number',
				'0x10',
				'Infinity',
				-1,
				Number.MAX_SAFE_INTEGER + 1,
				'-1e-999',
				'9007199254740991.1'
			].map((nominal) => ({ nominal })),
			{ tipe: 'credit' },
			{ jenis: 'modal' },
			{ tipe: 'out', jenis: 'pendapatan_usaha' },
			{ sumber: 'unknown' },
			{ waktu: 'not-a-date' },
			{ waktu: null },
			{ metode_bayar: 'transfer' },
			{ deskripsi: '' }
		];
		for (const bad of invalid) {
			const before = await snapshot();
			await assert.rejects(
				write('POST', {
					payload: [validRow({ id: 'invalid-head' }), validRow({ id: 'invalid-tail', ...bad })]
				}),
				hasStatus(400)
			);
			assert.deepEqual(await snapshot(), before);
		}
	});
	await test('fresh/legacy string replay acknowledgements and stored money are canonical, qris becomes non-tunai', async () => {
		const row = validRow({ id: 'canonical', nominal: '100000.123456', metode_bayar: 'qris' });
		for (let attempt = 0; attempt < 2; attempt++) {
			const response = await write('POST', { payload: row });
			assert.equal(response.status, 200);
			const result = await response.json();
			assert.equal(result.data[0].nominal, 100000);
			assert.equal(result.data[0].metode_bayar, 'non-tunai');
			assert.equal(result.duplicate === true, attempt === 1);
		}
		const stored = await db
			.prepare(
				"SELECT nominal,metode_bayar FROM buku_kas WHERE id='canonical' AND cabang_id='samarinda'"
			)
			.first();
		assert.deepEqual({ ...stored }, { nominal: 100000, metode_bayar: 'non-tunai' });
		assert.equal(
			(
				await db
					.prepare("SELECT COUNT(*) AS n FROM buku_kas WHERE id='canonical'")
					.first<{ n: number }>()
			)?.n,
			1
		);
	});
	await test('concurrent first writes with the same manual-ledger ID acknowledge one insert and one duplicate', async () => {
		const id = 'concurrent-manual-insert';
		const row = validRow({ id, cabang_id: 'samarinda', nominal: '25000.6' });
		const insert = () =>
			insertBukuKasRowsForBranch(
				platform,
				branchContext('samarinda'),
				session as App.Locals['authSession'],
				[{ ...row }]
			);
		const replies = await Promise.all([insert(), insert()]);
		assert.equal(
			replies.filter((reply) => 'duplicate' in reply && reply.duplicate === true).length,
			1
		);
		assert.ok(replies.every((reply) => reply.data[0]?.nominal === 25001));
		assert.equal(
			(
				await db
					.prepare('SELECT COUNT(*) AS n FROM buku_kas WHERE cabang_id=? AND id=?')
					.bind('samarinda', id)
					.first<{ n: number }>()
			)?.n,
			1
		);
		assert.equal(
			(
				await db
					.prepare(
						"SELECT COUNT(*) AS n FROM audit_logs WHERE cabang_id=? AND action='buku_kas.insert' AND entity_id=?"
					)
					.bind('samarinda', id)
					.first<{ n: number }>()
			)?.n,
			1
		);
	});
	await test('manual ledger insert skips same-branch duplicates without suppressing foreign ID conflicts', async () => {
		const existing = validRow({ id: 'mixed-existing' });
		await write('POST', { payload: existing });
		const next = await write('POST', { payload: [existing, validRow({ id: 'mixed-new' })] });
		assert.equal((await next.json()).duplicate, undefined);
		const repeated = validRow({ id: 'ambiguous-batch-id' });
		const beforeRepeated = await snapshot();
		await assert.rejects(
			write('POST', { payload: [repeated, { ...repeated, nominal: 500 }] }),
			hasStatus(409)
		);
		assert.deepEqual(await snapshot(), beforeRepeated);
		const foreign = 'foreign-owned-manual-id';
		await db
			.prepare(
				`INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal)
			VALUES(?,'berau','2026-10-05T00:00:00.000Z','catat','in','lainnya',500)`
			)
			.bind(foreign)
			.run();
		const before = await snapshot();
		await assert.rejects(
			write('POST', {
				payload: [validRow({ id: 'foreign-conflict-head' }), validRow({ id: foreign })]
			})
		);
		assert.deepEqual(await snapshot(), before);
	});
	await test('PATCH invalid domain and known scope conflicts cannot bypass canonical validation or revision', async () => {
		await db
			.prepare(
				"INSERT INTO buku_kas(id,cabang_id,tipe,jenis,sumber,nominal,waktu,metode_bayar,deskripsi) VALUES('patch-domain','samarinda','out','beban_usaha','catat',1000,'2026-10-05T00:00:00.000Z','tunai','Awal')"
			)
			.run();
		for (const payload of [
			{ nominal: false },
			{ nominal: '-1e-999' },
			{ jenis: 'pendapatan_usaha' },
			{ sumber: 'invalid' },
			{ waktu: false },
			{ deskripsi: null }
		]) {
			const before = await snapshot();
			await assert.rejects(
				write('PATCH', { where: { id: 'patch-domain' }, payload: { revision: 0, ...payload } }),
				hasStatus(400)
			);
			assert.deepEqual(await snapshot(), before);
		}
		for (const field of ['cabang_id', 'branch']) {
			const before = await snapshot();
			await assert.rejects(
				write('PATCH', {
					where: { id: 'patch-domain' },
					payload: { revision: 0, nominal: 500, [field]: 'berau' }
				}),
				hasStatus(403)
			);
			assert.deepEqual(await snapshot(), before);
		}
		assert.equal(
			(
				await write('PATCH', {
					where: { id: 'patch-domain' },
					payload: { revision: 0, nominal: '25000.6' }
				})
			).status,
			200
		);
		assert.deepEqual(
			{
				...(await db
					.prepare("SELECT nominal,revision FROM buku_kas WHERE id='patch-domain'")
					.first())
			},
			{ nominal: 25001, revision: 1 }
		);
	});
	await test('unauthorized and conflicting top-level branch never write; POS cannot use manual insert', async () => {
		const before = await snapshot();
		await assert.rejects(write('POST', { payload: validRow() }, null), hasStatus(401));
		await assert.rejects(write('POST', { branch: 'berau', payload: validRow() }), hasStatus(403));
		await assert.rejects(
			write(
				'PATCH',
				{ where: { id: 'patch-domain' }, payload: { revision: 1, nominal: 500 } },
				'kasir'
			),
			hasStatus(403)
		);
		await assert.rejects(write('POST', { payload: validRow({ sumber: 'pos' }) }), hasStatus(409));
		assert.deepEqual(await snapshot(), before);
	});
	await test('late INSERT failure is one-statement rollback, not committed first row', async () => {
		await db
			.prepare(
				"CREATE TRIGGER owned_ledger_tail_fault BEFORE INSERT ON buku_kas WHEN NEW.id='fault-tail' BEGIN SELECT RAISE(ABORT,'OWNED_LEDGER_TAIL_FAULT'); END"
			)
			.run();
		const before = await snapshot();
		await assert.rejects(
			write('POST', { payload: [validRow({ id: 'fault-head' }), validRow({ id: 'fault-tail' })] }),
			(error: unknown) => {
				let current = error;
				for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
					if (current.message.includes('OWNED_LEDGER_TAIL_FAULT')) return true;
					current = current.cause;
				}
				return false;
			}
		);
		assert.deepEqual(await snapshot(), before);
		await db.prepare('DROP TRIGGER owned_ledger_tail_fault').run();
	});
} finally {
	await close();
}
console.log(
	'ledger-validation: decoder + actual handler/batch/canonical replay/branch/domain/failure assertions passed'
);
