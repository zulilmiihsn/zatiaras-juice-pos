import type { D1PreparedStatement } from '@cloudflare/workers-types';
import { deterministicSummaryId, manifestIntactSql } from './archiveService';
import { type ArchiveRow, type ArchiveSnapshot, summarizeManualRows } from './archiveSnapshot';
import type { ArchiveChunkContext } from './archiveChunkJob';

/** Baris chunk yang lolos budget byte: header dan detailnya tidak terpisah. */
export interface FittedChunk {
	snapshot: ArchiveSnapshot;
	bukuKas: ArchiveRow[];
	transaksiKasir: Array<Record<string, unknown>>;
	hasMore: boolean;
}

/**
 * Batch finalisasi atomik: klaim finalisasi, ringkasan kas manual, hapus ID snapshot yang
 * persis sama, tandai job selesai. Setiap efek dijaga klaim `finalizing` milik job ini.
 */
export function buildFinalizeStatements(
	ctx: ArchiveChunkContext,
	input: {
		archiveJobId: string;
		jobOwner: string;
		finalizeToken: string;
		chunk: FittedChunk;
		total: number;
	}
): D1PreparedStatement[] {
	const { rawDb, branch, cutoff } = ctx;
	const { archiveJobId, jobOwner, finalizeToken, chunk, total } = input;
	const { bukuKas, transaksiKasir } = chunk;
	const { checksum, key, itemManifest, tkIds } = chunk.snapshot;

	const manualSummaries = summarizeManualRows(bukuKas);
	const tkIdsJson = JSON.stringify(tkIds);
	const bukuKasIdsJson = JSON.stringify(itemManifest.map((m) => m.id));
	const nowMs = Date.now();
	// Validate the snapshot once, before this batch starts deleting its rows.
	const manifestOk = manifestIntactSql();
	const statements = [
		// A successful claim is the stable guard for every effect in this atomic batch.
		rawDb
			.prepare(
				`UPDATE archive_jobs SET status = 'finalizing', owner_token = ?, updated_at = ?
				 WHERE id = ? AND owner_token = ? AND status IN ('claimed','uploading')
				 AND lease_expires_at > ?
				 AND EXISTS (SELECT 1 FROM kiosk_shift_cutover WHERE cabang_id = ?) = ?
				 AND NOT EXISTS (SELECT 1 FROM sesi_toko WHERE cabang_id = ? AND is_active = 1)
				 AND NOT EXISTS (SELECT 1 FROM buku_kas
					WHERE cabang_id = ? AND sumber = 'pos' AND preparation_state = 'pending' AND ${ctx.start ? 'julianday(waktu) < julianday(?) AND julianday(waktu) >= julianday(?)' : 'waktu < ?'})
				 AND ${manifestOk}
				 AND (SELECT COUNT(*) FROM archive_job_items WHERE job_id = ? AND cabang_id = ?) = ?
				 AND (SELECT COUNT(*) FROM transaksi_kasir tk
				      JOIN archive_job_items m ON m.buku_kas_id = tk.buku_kas_id AND m.cabang_id = tk.cabang_id
				      WHERE m.job_id = ?) = ?
				 AND NOT EXISTS (SELECT 1 FROM json_each(?) expected
				      WHERE NOT EXISTS (SELECT 1 FROM transaksi_kasir tk WHERE tk.cabang_id = ? AND tk.id = expected.value))`
			)
			.bind(
				finalizeToken,
				new Date().toISOString(),
				archiveJobId,
				jobOwner,
				nowMs,
				branch,
				ctx.coordinate ? 1 : 0,
				branch,
				branch,
				cutoff,
				...(ctx.start ? [ctx.start] : []),
				branch,
				archiveJobId,
				archiveJobId,
				branch,
				itemManifest.length,
				archiveJobId,
				tkIds.length,
				tkIdsJson,
				branch
			)
	];
	const jobGuard = `EXISTS (SELECT 1 FROM archive_jobs WHERE id = ? AND owner_token = ? AND status = 'finalizing')`;

	// 1. Ringkasan arsip manual, ID deterministik job+dimensi (retry tidak ganda).
	// Satu statement per chunk (JSON), bukan satu INSERT per grup, agar
	// batch atomik tak membengkak saat chunk berisi ribuan baris manual.
	const summaryRows = [...manualSummaries.values()].map((s) => ({
		id: deterministicSummaryId(archiveJobId, s.tanggal_wita, s.tipe, s.jenis, s.metode_bayar),
		tanggal_wita: s.tanggal_wita,
		tipe: s.tipe,
		jenis: s.jenis,
		metode_bayar: s.metode_bayar,
		jumlah_transaksi: s.count,
		total_nominal: s.total_nominal
	}));
	if (summaryRows.length) {
		statements.push(
			rawDb
				.prepare(
					`INSERT INTO ringkasan_kas_arsip_harian (
					id, cabang_id, archive_id, tanggal_wita, tipe, jenis, metode_bayar,
					jumlah_transaksi, total_nominal, created_at
				)
				SELECT json_extract(value, '$.id'), ?, ?, json_extract(value, '$.tanggal_wita'),
					json_extract(value, '$.tipe'), json_extract(value, '$.jenis'),
					json_extract(value, '$.metode_bayar'), json_extract(value, '$.jumlah_transaksi'),
					json_extract(value, '$.total_nominal'), ?
				FROM json_each(?)
				WHERE ${jobGuard} AND NOT EXISTS (
					SELECT 1 FROM ringkasan_kas_arsip_harian r WHERE r.id = json_extract(value, '$.id')
				)`
				)
				.bind(
					branch,
					archiveJobId,
					new Date().toISOString(),
					JSON.stringify(summaryRows),
					archiveJobId,
					finalizeToken
				)
		);
	}

	// 2. Delete exact snapshot IDs under the winning claim (no recheck after deletion).
	// transaksi detail dulu, header terakhir.
	// Satu statement per tabel: ID chunk sebagai satu parameter JSON.
	statements.push(
		rawDb
			.prepare(
				`DELETE FROM transaksi_kasir WHERE cabang_id = ?
				 AND id IN (SELECT value FROM json_each(?)) AND ${jobGuard}`
			)
			.bind(branch, tkIdsJson, archiveJobId, finalizeToken),
		rawDb
			.prepare(
				`DELETE FROM buku_kas WHERE cabang_id = ?
				 AND id IN (SELECT value FROM json_each(?)) AND ${jobGuard}`
			)
			.bind(branch, bukuKasIdsJson, archiveJobId, finalizeToken)
	);

	statements.push(
		rawDb
			.prepare(
				`UPDATE archive_jobs SET status = 'completed', object_key = ?, checksum = ?, counts = ?, updated_at = ?
				 WHERE id = ? AND cabang_id = ? AND owner_token = ? AND status = 'finalizing'`
			)
			.bind(
				key,
				checksum,
				JSON.stringify({
					total,
					buku_kas: bukuKas.length,
					transaksi_kasir: transaksiKasir.length,
					...(ctx.range ? { range: ctx.range } : {})
				}),
				new Date().toISOString(),
				archiveJobId,
				branch,
				finalizeToken
			)
	);
	return statements;
}
