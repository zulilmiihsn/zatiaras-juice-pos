import assert from 'node:assert/strict';
import { ARCHIVE_CHUNK_HEADERS } from '../lib/server/archive/archiveUseCase';
import { POST } from '../routes/api/archive/+server';
import { acquireArchiveJob } from '../lib/server/archive/archiveService';
import { createTestD1 } from './helpers/testD1';

const { db, close } = await createTestD1();
const objects = new Map<string, string>();
let onUpload: () => Promise<void> = async () => {};
let corrupt = false;
let conflict = false;
const storage = {
	async put(key: string, value: string, options: { onlyIf: { etagDoesNotMatch: string } }) {
		assert.equal(options.onlyIf.etagDoesNotMatch, '*');
		if (conflict) return null;
		objects.set(key, value);
		await onUpload();
	},
	async get(key: string) {
		return objects.has(key)
			? { text: async () => (corrupt ? 'CORRUPT' : objects.get(key)!) }
			: null;
	}
};
async function archive(year = 2026, hub?: unknown) {
	return POST({
		request: new Request('https://test.invalid/api/archive', {
			method: 'POST',
			body: JSON.stringify({ before_year: year })
		}),
		locals: {
			authSession: { id: 's', userId: 'u', username: 'owner', role: 'pemilik', branch: 'samarinda' }
		},
		platform: { env: { DB_SAMARINDA_GROUP: db, STORAGE: storage, REALTIME_HUB: hub } }
	} as unknown as Parameters<typeof POST>[0]);
}
async function reset(count: number) {
	objects.clear();
	corrupt = false;
	conflict = false;
	onUpload = async () => {};
	await db.batch(
		[
			'DROP TRIGGER IF EXISTS fail_archive',
			...[
				'transaksi_kasir',
				'buku_kas',
				'archive_job_items',
				'archive_jobs',
				'ringkasan_kas_arsip_harian',
				'sesi_toko',
				'pengaturan'
			].map((table) => `DELETE FROM ${table}`)
		].map((q) => db.prepare(q))
	);
	await db.batch(
		Array.from({ length: count }, (_, i) =>
			db
				.prepare(
					`INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal,metode_bayar)
		 VALUES(?,'samarinda','2025-12-01','catat','in','pendapatan_usaha',1000,'tunai')`
				)
				.bind(`bk${i}`)
		)
	);
}
async function totals() {
	return {
		rows: await db.prepare('SELECT COUNT(*) AS n FROM buku_kas').first<number>('n'),
		amount: await db
			.prepare('SELECT COALESCE(SUM(total_nominal),0) AS n FROM ringkasan_kas_arsip_harian')
			.first<number>('n'),
		active: await db
			.prepare(
				"SELECT COUNT(*) AS n FROM archive_jobs WHERE status IN ('claimed','uploading','finalizing')"
			)
			.first<number>('n')
	};
}
try {
	await reset(1);
	await db.prepare("INSERT INTO kiosk_shift_cutover(cabang_id) VALUES ('samarinda')").run();
	await assert.rejects(archive(), (error: { status?: number }) => error.status === 503);
	assert.deepEqual(await totals(), { rows: 1, amount: 0, active: 0 });
	assert.equal(objects.size, 0);
	const events: string[] = [];
	const hub = {
		idFromName: (name: string) => {
			assert.equal(name, 'cashier:samarinda');
			return name;
		},
		get: () => ({
			fetch: async (request: Request) => {
				const { branch, input } = (await request.json()) as {
					branch: string;
					input: { action: string; id: string };
				};
				assert.equal(new URL(request.url).pathname, '/owner/archive-job');
				assert.equal(branch, 'samarinda');
				events.push(input.action);
				assert.equal(
					await db
						.prepare('SELECT status FROM archive_jobs WHERE cabang_id=? AND id=?')
						.bind(branch, input.id)
						.first('status'),
					input.action === 'reserve' ? 'claimed' : 'completed'
				);
				return Response.json({ ok: true });
			}
		})
	};
	onUpload = async () => {
		events.push('upload');
	};
	await archive(2026, hub);
	assert.deepEqual(events, ['reserve', 'upload', 'release']);
	assert.deepEqual(await totals(), { rows: 0, amount: 1000, active: 0 });
	await db.prepare("DELETE FROM kiosk_shift_cutover WHERE cabang_id = 'samarinda'").run();
	await reset(1);
	onUpload = async () => {
		await db.prepare("INSERT INTO kiosk_shift_cutover(cabang_id) VALUES ('samarinda')").run();
	};
	await assert.rejects(archive(), (error: { status?: number }) => error.status === 409);
	assert.deepEqual(await totals(), { rows: 1, amount: 0, active: 0 });
	await db.prepare("DELETE FROM kiosk_shift_cutover WHERE cabang_id = 'samarinda'").run();

	await reset(1);
	conflict = true;
	await assert.rejects(
		() => archive(),
		(e: { status?: number }) => e.status === 409
	);
	assert.deepEqual(await totals(), { rows: 1, amount: 0, active: 0 });
	assert.equal(objects.size, 0);

	// A preview range must never be silently ignored by the legacy mutating endpoint.
	await reset(1);
	await assert.rejects(
		async () =>
			POST({
				request: new Request('https://test.invalid/api/archive', {
					method: 'POST',
					body: JSON.stringify({ before_year: 2026, from: '2025-12-02', through: '2025-12-03' })
				}),
				locals: {
					authSession: {
						id: 's',
						userId: 'u',
						username: 'owner',
						role: 'pemilik',
						branch: 'samarinda'
					}
				},
				platform: { env: { DB_SAMARINDA_GROUP: db, STORAGE: storage } }
			} as unknown as Parameters<typeof POST>[0]),
		(e: { status?: number }) => e.status === 400
	);
	assert.deepEqual(await totals(), { rows: 1, amount: 0, active: 0 });
	assert.equal(objects.size, 0);
	const { runArchive } = await import('../lib/server/archive/archiveUseCase');
	const { branchContext } = await import('../lib/server/branchResolver');
	await db
		.prepare(
			"INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal) VALUES('range-in','samarinda','2025-12-02T00:00:00+08:00','catat','in','pendapatan_usaha',17),('range-end','samarinda','2025-12-02T15:59:59.999Z','catat','in','pendapatan_usaha',19),('range-after','samarinda','2025-12-02T16:00:00.000Z','catat','in','pendapatan_usaha',23)"
		)
		.run();
	const rangeResult = await runArchive(db, storage, branchContext('samarinda'), 2026, {
		range: { from: '2025-12-02', through: '2025-12-02' },
		chunkHeaders: 1,
		maxChunks: 3
	});
	assert.equal(rangeResult.kind, 'completed');
	assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM buku_kas').first('n'), 2);
	assert.equal(
		await db
			.prepare("SELECT COUNT(*) AS n FROM buku_kas WHERE id IN ('bk0','range-after')")
			.first('n'),
		2
	);
	assert.equal((await totals()).amount, 36);
	for (const content of objects.values()) {
		const snapshot = JSON.parse(content);
		assert.equal(snapshot.meta.date_range.from, '2025-12-02');
		assert.equal(snapshot.meta.date_range.through, '2025-12-02');
		assert.equal(snapshot.buku_kas.length, 1);
	}
	const emptyRange = await runArchive(db, storage, branchContext('samarinda'), 2026, {
		range: { from: '2025-12-02', through: '2025-12-02' }
	});
	assert.equal(emptyRange.kind, 'completed');
	if (emptyRange.kind === 'completed') assert.equal(emptyRange.parts.length, 2);
	await reset(1);
	corrupt = true;
	await assert.rejects(() =>
		runArchive(db, storage, branchContext('samarinda'), 2026, {
			range: { from: '2025-12-01', through: '2025-12-01' }
		})
	);
	assert.deepEqual(await totals(), { rows: 1, amount: 0, active: 0 });
	await reset(1);
	onUpload = async () => {
		await db.prepare("UPDATE buku_kas SET revision = revision + 1 WHERE id='bk0'").run();
	};
	await assert.rejects(
		() =>
			runArchive(db, storage, branchContext('samarinda'), 2026, {
				range: { from: '2025-12-01', through: '2025-12-01' }
			}),
		(e: { status?: number }) => e.status === 409
	);
	assert.deepEqual(await totals(), { rows: 1, amount: 0, active: 0 });
	// ARCHIVE_CHUNK_HEADERS + 1: batas chunk dan respons completed multi-bagian.
	for (const count of [1, 20, 21, 45, 101, ARCHIVE_CHUNK_HEADERS + 1]) {
		await reset(count);
		const first = await archive();
		assert.equal(first.status, 200);
		assert.deepEqual(await totals(), { rows: 0, amount: count * 1000, active: 0 });
		assert.equal(await db.prepare('SELECT status FROM archive_jobs').first('status'), 'completed');
		const retry = (await (await archive()).json()) as { resumed?: boolean };
		assert.equal(retry.resumed, true);
		// Satu objek R2 per ARCHIVE_CHUNK_HEADERS header.
		const expectedParts = Math.max(1, Math.ceil(count / ARCHIVE_CHUNK_HEADERS));
		assert.equal(objects.size, expectedParts);
		const firstJson = (await first.json()) as {
			content?: string;
			parts?: Array<{ key: string; checksum: string; count: number }>;
		};
		assert.equal(firstJson.parts?.length, expectedParts);
		assert.equal(
			Object.hasOwn(firstJson, 'content'),
			false,
			'All completed shapes are metadata-only'
		);
		for (const part of firstJson.parts || []) {
			assert.ok(objects.has(part.key));
		}
		assert.deepEqual(await totals(), { rows: 0, amount: count * 1000, active: 0 });
	}
	// New eligible data must not be hidden by the prior completed pointer.
	await db
		.prepare(
			"INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal) VALUES('new','samarinda','2025-12-02','catat','in','pendapatan_usaha',500)"
		)
		.run();
	assert.equal((await archive()).status, 200);
	// Kasus terakhir loop: ARCHIVE_CHUNK_HEADERS + 1 header @1000, lalu 500 baru.
	assert.equal((await totals()).amount, (ARCHIVE_CHUNK_HEADERS + 1) * 1000 + 500);
	for (const conflict of ['edit', 'delete', 'session', 'lease', 'takeover']) {
		await reset(45);
		onUpload = async () => {
			if (conflict === 'edit')
				await db
					.prepare("UPDATE buku_kas SET revision=revision+1, nominal=2000 WHERE id='bk0'")
					.run();
			if (conflict === 'delete') await db.prepare("DELETE FROM buku_kas WHERE id='bk0'").run();
			if (conflict === 'session')
				await db
					.prepare(
						"INSERT INTO sesi_toko(id,cabang_id,waktu_buka,is_active,kas_awal) VALUES('open','samarinda','2026-09-16',1,0)"
					)
					.run();
			if (conflict === 'lease' || conflict === 'takeover')
				await db.prepare('UPDATE archive_jobs SET lease_expires_at=0').run();
			if (conflict === 'takeover') await acquireArchiveJob(db, 'samarinda', 2027, '2027-01-01');
		};
		await assert.rejects(archive, (e: { status?: number }) => e.status === 409);
		assert.deepEqual(await totals(), {
			rows: conflict === 'delete' ? 44 : 45,
			amount: 0,
			active: conflict === 'takeover' ? 1 : 0
		});
	}
	await reset(45);
	await db
		.prepare(
			"CREATE TRIGGER fail_archive BEFORE DELETE ON buku_kas WHEN OLD.id='bk25' BEGIN SELECT RAISE(ABORT,'injected failure'); END"
		)
		.run();
	await assert.rejects(archive);
	assert.deepEqual(await totals(), { rows: 45, amount: 0, active: 0 });
	await reset(1);
	corrupt = true;
	await assert.rejects(archive);
	assert.deepEqual(await totals(), { rows: 1, amount: 0, active: 0 });
	await reset(1);
	let release!: () => void;
	const barrier = new Promise<void>((resolve) => {
		release = resolve;
	});
	let uploaded!: () => void;
	const ready = new Promise<void>((resolve) => {
		uploaded = resolve;
	});
	onUpload = async () => {
		uploaded();
		await barrier;
	};
	const first = archive();
	await ready;
	try {
		await assert.rejects(
			() => archive(2027),
			(e: { status?: number }) => e.status === 409
		);
	} finally {
		release();
	}
	assert.equal((await first).status, 200);
	assert.deepEqual(await totals(), { rows: 0, amount: 1000, active: 0 });
	console.log(
		'archive-guard-tests: actual handler normal/chunks/retry/conflicts/rollback passed',
		process.argv.includes('--d1') ? '(workerd D1)' : '(SQLite)'
	);
} finally {
	await close();
}
