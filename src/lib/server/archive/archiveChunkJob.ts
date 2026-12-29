/**
 * Satu chunk arsip sebagai job sendiri: pra-kondisi, baca, klaim, snapshot satu objek R2,
 * readback, lalu finalisasi atomik. Finalisasi per chunk memakai guard + kontrak yang sama
 * dengan alur tunggal lama; ledger tidak pernah terhapus tanpa snapshot terverifikasi.
 */

import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from '../branchResolver';
import {
	acquireArchiveJob,
	sealManifestItems,
	setJobStatus,
	verifyReadbackBytes
} from './archiveService';
import {
	ARCHIVE_CHUNK_MAX_BYTES,
	readArchiveChunk,
	type ArchiveChunkCursor
} from './archiveChunkReader';
import {
	ArchiveUseCaseError,
	type ArchiveRow,
	type ArchiveSnapshot,
	buildArchiveSnapshot
} from './archiveSnapshot';
import { type FittedChunk, buildFinalizeStatements } from './archiveFinalize';

export interface ArchiveBucket {
	put(key: string, value: string, opts?: unknown): Promise<unknown>;
	get(
		key: string
	): Promise<null | { text: () => Promise<string>; body?: ReadableStream<Uint8Array> }>;
}

export interface ArchivePart {
	jobId: string;
	key: string;
	filename: string;
	checksum: string;
	count: number;
	counts: { buku_kas: number; transaksi_kasir: number };
}

export interface ArchiveChunkContext {
	rawDb: D1Database;
	bucket: ArchiveBucket;
	branch: BranchContext;
	year: number;
	cutoff: string;
	cutoffWita: Date;
	start?: string;
	range?: { from: string; through: string };
	coordinate?: (action: 'reserve' | 'release', jobId: string) => Promise<void>;
}

export type ArchiveChunkOutcome =
	| { empty: true }
	| { empty: false; part: ArchivePart; nextCursor: ArchiveChunkCursor; hasMore: boolean };

type ArchiveChunkRead = Awaited<ReturnType<typeof readArchiveChunk>>;

/** Pra-kondisi konflik sebelum klaim (sesi aktif, pesanan Antrean). Per chunk. */
async function assertArchivePreconditions(
	rawDb: D1Database,
	branch: BranchContext,
	cutoff: string,
	start?: string
): Promise<void> {
	const activeSessionPre = (await rawDb
		.prepare(`SELECT id FROM sesi_toko WHERE cabang_id = ? AND is_active = 1 LIMIT 1`)
		.bind(branch)
		.first()) as { id?: string } | null;
	if (activeSessionPre?.id) {
		throw new ArchiveUseCaseError(
			409,
			'Konflik arsip: Sesi toko masih aktif di cabang ini. Tutup sesi kasir terlebih dahulu.'
		);
	}
	// Antrean transaksi offline ada di IndexedDB perangkat, tidak terlihat server. Replay yang
	// tiba sesudah arsip tetap aman: barisnya di bawah cutoff dan ikut terarsip pada panggilan
	// berikutnya karena runArchive menghitung ulang baris yang memenuhi syarat.
	const pendingOrdersPre = (await rawDb
		.prepare(
			`SELECT count(*) as cnt FROM buku_kas
			 WHERE cabang_id = ? AND sumber = 'pos' AND preparation_state = 'pending' AND ${start ? 'julianday(waktu) < julianday(?) AND julianday(waktu) >= julianday(?)' : 'waktu < ?'}`
		)
		.bind(branch, cutoff, ...(start ? [start] : []))
		.first()) as { cnt?: number } | null;
	if (!Number.isSafeInteger(pendingOrdersPre?.cnt))
		throw new ArchiveUseCaseError(503, 'Status Antrean belum dapat diperiksa.');
	if (pendingOrdersPre && Number(pendingOrdersPre.cnt) > 0) {
		throw new ArchiveUseCaseError(
			409,
			`Konflik arsip: Ada ${pendingOrdersPre.cnt} pesanan Antrean belum selesai. Selesaikan dulu sebelum mengarsipkan.`
		);
	}
}

/** Klaim job atomik per cabang (cutoff berbeda pun saling eksklusi). */
async function claimChunkJob(ctx: ArchiveChunkContext) {
	try {
		return await acquireArchiveJob(ctx.rawDb, ctx.branch, ctx.year, ctx.cutoff);
	} catch (e) {
		if ((e as Error & { code?: string }).code === 'ARCHIVE_LOCKED') {
			throw new ArchiveUseCaseError(
				409,
				'Proses pengarsipan sedang berjalan untuk cabang ini. Coba lagi nanti.'
			);
		}
		throw e;
	}
}

/**
 * Kecilkan snapshot bila di atas budget byte; sisa ikut chunk berikut.
 * Kursor dihitung dari baris TERAKHIR yang kept agar tak ada yang hilang.
 */
function fitChunkToBudget(
	ctx: ArchiveChunkContext,
	archiveJobId: string,
	partSeq: number | null,
	peek: ArchiveChunkRead
): FittedChunk {
	const build = (bukuKas: ArchiveRow[], transaksiKasir: Array<Record<string, unknown>>) =>
		buildArchiveSnapshot({
			branch: ctx.branch,
			year: ctx.year,
			cutoffWita: ctx.cutoffWita,
			archiveJobId,
			bukuKas,
			transaksiKasir,
			range: ctx.range,
			partSuffix: partSeq
		});

	let { bukuKas, transaksiKasir, hasMore } = peek;
	let snapshot = build(bukuKas, transaksiKasir);
	// Paruh sampai muat atau tinggal satu header (1000 header = maks 10 paruhan).
	while (
		Buffer.byteLength(snapshot.content, 'utf8') > ARCHIVE_CHUNK_MAX_BYTES &&
		bukuKas.length > 1
	) {
		const keep = Math.max(1, Math.ceil(bukuKas.length / 2));
		bukuKas = bukuKas.slice(0, keep);
		const kept = new Set(bukuKas.map((r) => String(r.id)));
		transaksiKasir = transaksiKasir.filter((r) => kept.has(String(r.buku_kas_id)));
		hasMore = true;
		snapshot = build(bukuKas, transaksiKasir);
	}
	// A header and its details are indivisible. Never upload an oversized last group.
	if (Buffer.byteLength(snapshot.content, 'utf8') > ARCHIVE_CHUNK_MAX_BYTES) {
		throw new ArchiveUseCaseError(
			413,
			'Transaksi melebihi batas ukuran satu snapshot arsip. Pengarsipan dibatalkan tanpa menghapus data transaksi ini; perlu review operator.'
		);
	}
	return { snapshot, bukuKas, transaksiKasir, hasMore };
}

/** Simpan ke R2 DULU lalu verifikasi ISI readback (hash + ukuran), bukan sekadar ada. */
async function uploadAndVerifySnapshot(
	ctx: ArchiveChunkContext,
	archiveJobId: string,
	snapshot: ArchiveSnapshot,
	total: number
): Promise<void> {
	const { bucket, branch, year } = ctx;
	const { content, checksum, key } = snapshot;
	// Kalau put gagal, error dilempar & JANGAN hapus apa pun dari DB.
	const stored = await bucket.put(key, content, {
		// Native bindings must also reject overwrites. The shared relay enforces this itself.
		onlyIf: { etagDoesNotMatch: '*' },
		httpMetadata: { contentType: 'application/json' },
		customMetadata: {
			branch,
			archive_id: archiveJobId,
			before_year: String(year),
			count: String(total),
			sha256: checksum
		}
	});
	if (stored === null)
		throw new ArchiveUseCaseError(409, 'Key arsip sudah dipakai. Data transaksi tidak dihapus.');

	const readback = await bucket.get(key);
	if (!readback) {
		throw new ArchiveUseCaseError(
			500,
			'Verifikasi integritas arsip R2 gagal: objek tidak dapat dibaca kembali'
		);
	}
	verifyReadbackBytes(content, await readback.text());
}

/** Pointer legacy agar UI lama tetap resume; bukan sumber status utama. */
async function writeLegacyPointer(
	ctx: ArchiveChunkContext,
	archiveJobId: string,
	snapshot: ArchiveSnapshot,
	total: number
): Promise<void> {
	const { rawDb, branch, year } = ctx;
	if (ctx.range) return; // A bounded archive must not masquerade as a legacy before-year archive.
	await rawDb
		.prepare(
			`INSERT INTO pengaturan (id, cabang_id, kunci, nilai, updated_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(cabang_id, kunci) DO UPDATE SET nilai = excluded.nilai, updated_at = excluded.updated_at`
		)
		.bind(
			crypto.randomUUID(),
			branch,
			`archive_job_${year}`,
			JSON.stringify({
				id: archiveJobId,
				status: 'completed',
				year,
				key: snapshot.key,
				filename: snapshot.filename,
				count: total,
				checksum: snapshot.checksum,
				completed_at: new Date().toISOString()
			}),
			new Date().toISOString()
		)
		.run()
		// Arsip sudah commit; gagal menulis pointer legacy tidak boleh membatalkannya.
		.catch(() => {});
}

/** Tandai job gagal atau orphan (snapshot terunggah, ledger utuh) setelah kegagalan di tengah chunk. */
async function markJobFailed(
	rawDb: D1Database,
	archiveJobId: string,
	jobOwner: string,
	err: unknown
): Promise<void> {
	if (typeof archiveJobId !== 'string' || typeof jobOwner !== 'string') return;
	const msg = err instanceof Error ? err.message : String(err);
	const orphan = /bersamaan|kedaluwarsa|lease|upload/i.test(msg);
	// Pembersihan best-effort: error asli proses arsip yang harus sampai ke pemanggil.
	await setJobStatus(rawDb, archiveJobId, jobOwner, orphan ? 'orphan' : 'failed').catch(() => {});
}

/** Proses satu chunk. `partSeq` null = bagian pertama (key tanpa akhiran nomor). */
export async function runArchiveChunkJob(
	ctx: ArchiveChunkContext,
	chunkCursor: ArchiveChunkCursor | null,
	partSeq: number | null,
	headersPerChunk: number
): Promise<ArchiveChunkOutcome> {
	const { rawDb, branch, cutoff } = ctx;

	// Pra-kondisi segar per chunk (sesi aktif, pesanan Antrean).
	await assertArchivePreconditions(rawDb, branch, cutoff, ctx.start);

	// Baca chunk dulu (tanpa job): kosong = selesai tanpa job sampah.
	// Row hilang antara recount dan baca (void/concurrent delete) ikut tertangani.
	const peek = await readArchiveChunk(
		rawDb,
		branch,
		cutoff,
		chunkCursor,
		headersPerChunk,
		ctx.start
	);
	if (peek.bukuKas.length === 0) return { empty: true };

	const job = await claimChunkJob(ctx);
	const archiveJobId = job.id;
	let jobOwner = job.owner_token;

	try {
		await ctx.coordinate?.('reserve', archiveJobId);
		// Tandai uploading (gagal ownership = worker lama, batalkan).
		if (!(await setJobStatus(rawDb, archiveJobId, jobOwner, 'uploading'))) {
			throw new ArchiveUseCaseError(409, 'Klaim arsip kedaluwarsa. Coba lagi.');
		}

		const chunk = fitChunkToBudget(ctx, archiveJobId, partSeq, peek);
		const { snapshot, bukuKas, transaksiKasir } = chunk;
		const lastKept = bukuKas[bukuKas.length - 1];
		const nextCursor: ArchiveChunkCursor = {
			waktu: String(lastKept.waktu),
			id: String(lastKept.id)
		};
		const total = bukuKas.length + transaksiKasir.length;
		await sealManifestItems(
			rawDb,
			archiveJobId,
			branch,
			snapshot.itemManifest.map((m) => ({
				id: m.id,
				transaction_id: m.transaction_id,
				revision: m.revision
			}))
		);

		await uploadAndVerifySnapshot(ctx, archiveJobId, snapshot, total);

		const finalizeToken = crypto.randomUUID();
		const finalResults = (await rawDb.batch(
			buildFinalizeStatements(ctx, { archiveJobId, jobOwner, finalizeToken, chunk, total })
		)) as unknown as Array<{ changes?: number; meta?: { changes?: number } }>;
		const claimChanges =
			typeof finalResults?.[0]?.changes === 'number'
				? finalResults[0].changes
				: (finalResults?.[0]?.meta?.changes ?? 0);
		if (claimChanges === 0) {
			throw new ArchiveUseCaseError(
				409,
				'Arsip berubah bersamaan (sesi/lease/edit/void). Snapshot orphan, ledger utuh. Coba lagi.'
			);
		}
		// Ownership changes only after the batch commits; on rollback/claim loss cleanup
		// must still use the original owner. Never describe a committed delete as untouched.
		jobOwner = finalizeToken;

		await writeLegacyPointer(ctx, archiveJobId, snapshot, total);

		return {
			empty: false,
			part: {
				jobId: archiveJobId,
				key: snapshot.key,
				filename: snapshot.filename,
				checksum: snapshot.checksum,
				count: total,
				counts: { buku_kas: bukuKas.length, transaksi_kasir: transaksiKasir.length }
			},
			nextCursor,
			hasMore: chunk.hasMore
		};
	} catch (err) {
		await markJobFailed(rawDb, archiveJobId, jobOwner, err);
		throw err;
	} finally {
		// The coordinator checks D1 before unlocking. A lost response is recoverable on the next open.
		await ctx.coordinate?.('release', archiveJobId).catch(() => undefined);
	}
}
