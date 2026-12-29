import assert from 'node:assert/strict';
import type { D1Database } from '@cloudflare/workers-types';
import { POST, PATCH } from '../../routes/api/buku-kas/+server';
import { branchContext } from '$lib/server/branchResolver';
import { insertBukuKasRowsForBranch } from '$lib/server/services/bukuKasService';
import { LedgerValidationError } from '$lib/server/ledgerValidation';

export function validManualLedgerRow(overrides: Record<string, unknown> = {}) {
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

export function expectLedgerValidationError(_fn: () => unknown, _pattern: RegExp) {
	assert.throws(
		_fn,
		(e: unknown) =>
			e instanceof LedgerValidationError && e.status === 400 && _pattern.test(e.message)
	);
}

export const hasHttpStatus = (expected: number) => (error: unknown) =>
	Boolean(error && typeof error === 'object' && 'status' in error && error.status === expected);

export function createLedgerRouteHarness(db: D1Database) {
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
	async function snapshot() {
		const values: Record<string, unknown> = {};
		for (const table of [
			'buku_kas',
			'audit_logs',
			'audit_log_outbox',
			'ringkasan_penjualan_harian'
		])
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
	return { platform, session, snapshot, write };
}

export type LedgerRouteHarness = ReturnType<typeof createLedgerRouteHarness>;

export async function verifyCatatShiftBinding(
	db: D1Database,
	harness: LedgerRouteHarness
): Promise<void> {
	const { session, snapshot, write } = harness;
	const shift = 'catat-direct-1';
	const row = validManualLedgerRow({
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
		await assert.rejects(writeRow({ queued_catat_user_id: 'different' }), hasHttpStatus(403));
		await assert.rejects(writeRow({ expected_catat_user_id: 'different' }), hasHttpStatus(403));
		await assert.rejects(writeRow({ branch: 'berau' }), hasHttpStatus(403));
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
			await assert.rejects(writeRow(change), hasHttpStatus(409));
		}
		assert.deepEqual(await snapshot(), committed);
		// A later approved correction must not be undone by an old network retry.
		await write('PATCH', {
			where: { id: 'catat-direct-row' },
			payload: { revision: 0, nominal: 7900 }
		});
		assert.equal((await (await writeRow()).json()).duplicate, true);
		await assert.rejects(writeRow({ nominal: 7900 }), hasHttpStatus(409));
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
	await assert.rejects(writeRow({ id: 'catat-after-close' }), hasHttpStatus(409));
	await assert.rejects(
		write('POST', {
			payload: validManualLedgerRow({ id: 'catat-live-after-close', id_sesi_toko: shift })
		}),
		hasHttpStatus(409)
	);
}

export async function verifyCatatKioskCoordinator(
	db: D1Database,
	harness: LedgerRouteHarness
): Promise<void> {
	const { platform, session, snapshot } = harness;
	const branch = branchContext('samarinda');
	const shift = 'catat-managed-active';
	const row = validManualLedgerRow({
		id: 'catat-managed-row',
		id_sesi_toko: shift,
		cabang_id: branch
	});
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
		await assert.rejects(send(platform, false), hasHttpStatus(503));
		await assert.rejects(send(connected, false), hasHttpStatus(409));
		await assert.rejects(send(connected, true), hasHttpStatus(409));
		const accepted = await send(connected, true);
		assert.ok('pending_sync' in accepted && accepted.pending_sync);
		assert.equal(attempts, 3);
		assert.deepEqual(await snapshot(), before, 'No second, direct D1 ledger write');
	} finally {
		await db.prepare('DELETE FROM sesi_toko WHERE cabang_id=? AND id=?').bind(branch, shift).run();
		await db.prepare('DELETE FROM kiosk_shift_cutover WHERE cabang_id=?').bind(branch).run();
	}
}
