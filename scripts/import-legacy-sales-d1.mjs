// Controlled legacy Supabase -> Cloudflare D1 import CLI (one branch at a time: samarinda or berau).
// Supports --freeze-snapshot, --preflight, --apply, and --verify-only. Never prints secrets or PII.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { verifyManifest } from './d1-backup.mjs';
import { rehearseLegacySales } from './rehearse-legacy-sales.ts';
import {
	applyLegacyImportChunks,
	buildLegacyTransactionPlans,
	chunkLegacyTransactionPlans,
	filterLegacySnapshotAgainstTarget
} from '../src/lib/server/legacyD1Import.ts';
import {
	connectActiveBranchD1,
	freezeSnapshot,
	loadVerifiedSnapshot,
	readLiveInvariants,
	readLiveTargetMatches
} from './import-legacy-sales-d1-io.mjs';

function parseArgs(argv) {
	const out = {
		mode: null,
		branch: null,
		snapshot: null,
		snapshotDir: null,
		supabaseEnvFile: null,
		backupManifest: null,
		activeInventory: null,
		expectHeaders: undefined,
		expectItems: undefined,
		expectAmount: undefined,
		expectMatched: undefined,
		chunkSize: 10
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--') continue;
		if (['--freeze-snapshot', '--preflight', '--apply', '--verify-only'].includes(arg)) {
			if (out.mode) throw new Error('Pilih tepat satu mode eksekusi');
			out.mode = arg.slice(2);
			continue;
		}
		const val = argv[++i];
		if (!val || val.startsWith('--')) throw new Error(`Nilai ${arg} wajib diisi`);
		if (arg === '--branch') out.branch = val;
		else if (arg === '--snapshot') out.snapshot = val;
		else if (arg === '--snapshot-dir') out.snapshotDir = val;
		else if (arg === '--supabase-env-file') out.supabaseEnvFile = val;
		else if (arg === '--backup-manifest') out.backupManifest = val;
		else if (arg === '--active-inventory') out.activeInventory = val;
		else if (arg === '--expect-headers') out.expectHeaders = Number(val);
		else if (arg === '--expect-items') out.expectItems = Number(val);
		else if (arg === '--expect-amount') out.expectAmount = Number(val);
		else if (arg === '--expect-matched') out.expectMatched = Number(val);
		else if (arg === '--chunk-size') out.chunkSize = Number(val);
		else throw new Error(`Argumen tidak dikenal: ${arg}`);
	}
	if (!out.mode)
		throw new Error('Mode wajib diisi (--freeze-snapshot|--preflight|--apply|--verify-only)');
	if (out.branch !== 'samarinda' && out.branch !== 'berau') {
		throw new Error('--branch wajib samarinda atau berau (Balikpapan dilarang)');
	}
	return out;
}

async function runWorkflow(args) {
	assert.ok(args.snapshot, '--snapshot wajib diisi');
	assert.ok(args.activeInventory, '--active-inventory wajib diisi');
	const {
		snapshot,
		sha256: snapHash,
		file: snapFile
	} = await loadVerifiedSnapshot(args.snapshot, args.branch);
	const { target, client } = await connectActiveBranchD1(args.activeInventory, args.branch);
	const beforeInv = await readLiveInvariants(client, args.branch);

	if (args.mode === 'verify-only') {
		const dayParity = beforeInv.dailySummary.map((row) => {
			const raw = beforeInv.rawWindowByDay.find(
				(r) => r.tanggal_penjualan === row.tanggal_penjualan
			);
			return {
				date: row.tanggal_penjualan,
				summaryTx: Number(row.jumlah_transaksi),
				rawTx: Number(raw?.jumlah_transaksi ?? 0),
				summaryGross: Number(row.penjualan_kotor),
				rawGross: Number(raw?.penjualan_kotor ?? 0),
				summaryCash: Number(row.penjualan_tunai),
				rawCash: Number(raw?.penjualan_tunai ?? 0),
				summaryNonCash: Number(row.penjualan_nontunai),
				rawNonCash: Number(raw?.penjualan_nontunai ?? 0),
				match:
					Number(row.jumlah_transaksi) === Number(raw?.jumlah_transaksi ?? -1) &&
					Number(row.penjualan_kotor) === Number(raw?.penjualan_kotor ?? -1) &&
					Number(row.penjualan_tunai) === Number(raw?.penjualan_tunai ?? -1) &&
					Number(row.penjualan_nontunai) === Number(raw?.penjualan_nontunai ?? -1)
			};
		});
		const allDaysMatch =
			dayParity.length === beforeInv.rawWindowByDay.length && dayParity.every((d) => d.match);
		console.log(
			JSON.stringify(
				{
					mode: 'verify-only',
					branch: args.branch,
					database: target.name,
					snapshotSha256: snapHash,
					invariants: { ...beforeInv, dailySummary: undefined, rawWindowByDay: undefined },
					windowDays: dayParity.length,
					allDaysMatch,
					dayParity
				},
				null,
				2
			)
		);
		assert.ok(allDaysMatch, 'Rekonsiliasi ringkasan harian vs buku_kas tidak cocok');
		assert.equal(beforeInv.activeShifts, 0, 'Shift aktif ditemukan');
		assert.equal(beforeInv.duplicateTransactions, 0, 'Transaksi duplikat ditemukan');
		assert.equal(beforeInv.orphanDetails, 0, 'Detail orphan ditemukan');
		assert.equal(beforeInv.foreignKeyErrors, 0, 'Pelanggaran FK ditemukan');
		return;
	}

	assert.ok(args.backupManifest, '--backup-manifest wajib diisi untuk preflight/apply');
	const verifiedBackup = await verifyManifest(args.backupManifest, {
		activeInventory: args.activeInventory,
		requireComplete: true
	});
	const backupDir = resolve(args.backupManifest, '..');
	const backupSqlPath = join(backupDir, `db_${args.branch}_group.sql`);
	const backupSql = await readFile(backupSqlPath, 'utf8');

	const { targetHeaders, targetDetails } = await readLiveTargetMatches(
		client,
		args.branch,
		snapshot
	);
	const filtered = filterLegacySnapshotAgainstTarget(snapshot, targetHeaders, targetDetails, {
		expectedMatched: args.expectMatched
	});
	const built = buildLegacyTransactionPlans(filtered.candidateSnapshot, args.branch);
	const chunks = chunkLegacyTransactionPlans(built.plans, { maxTransactions: args.chunkSize });

	if (args.expectHeaders !== undefined) {
		assert.equal(
			built.totals.headers,
			args.expectHeaders,
			`Jumlah kandidat header berbeda (${built.totals.headers} vs ${args.expectHeaders})`
		);
	}
	if (args.expectItems !== undefined) {
		assert.equal(
			built.totals.items,
			args.expectItems,
			`Jumlah kandidat item berbeda (${built.totals.items} vs ${args.expectItems})`
		);
	}
	if (args.expectAmount !== undefined) {
		assert.equal(
			built.totals.amount,
			args.expectAmount,
			`Omzet kandidat berbeda (${built.totals.amount} vs ${args.expectAmount})`
		);
	}

	// Local SQLite rehearsal against the fresh verified backup SQL.
	const rehearsal = rehearseLegacySales(
		filtered.candidateSnapshot,
		args.branch,
		{ daily: [], products: [] },
		backupSql,
		false
	);
	assert.equal(rehearsal.inserted, built.totals.headers);
	assert.equal(rehearsal.retryInserted, 0);
	assert.equal(rehearsal.details, built.totals.items);

	if (args.mode === 'preflight') {
		console.log(
			JSON.stringify(
				{
					mode: 'preflight',
					branch: args.branch,
					database: target.name,
					databaseId: target.id,
					backupVerified: verifiedBackup.manifestPath,
					snapshotFile: snapFile,
					snapshotSha256: snapHash,
					liveBefore: {
						latestMigration: beforeInv.latestMigration,
						activeShifts: beforeInv.activeShifts,
						stockPolicy: beforeInv.stockPolicy,
						bahanMutasiCount: beforeInv.bahanMutasiCount,
						bukuKasCount: beforeInv.bukuKasCount,
						transaksiKasirCount: beforeInv.transaksiKasirCount,
						posImporCount: beforeInv.posImporCount
					},
					filterSummary: filtered.summary,
					excludedHeaderCount: filtered.excludedHeaderIds.length,
					candidateTotals: built.totals,
					chunkCount: chunks.length,
					dailyDelta: built.dailyDelta,
					rehearsal: {
						inserted: rehearsal.inserted,
						retryInserted: rehearsal.retryInserted,
						details: rehearsal.details
					}
				},
				null,
				2
			)
		);
		return;
	}

	// Apply mode: strict pre-write guards.
	assert.equal(
		beforeInv.latestMigration,
		'0056_pos_impor_supabase.sql',
		'Migrasi 0056 belum terpasang pada D1 target'
	);
	assert.equal(beforeInv.activeShifts, 0, 'Shift masih aktif; hentikan impor');
	assert.equal(
		beforeInv.stockPolicy[0]?.mode,
		'ignored',
		'Kebijakan stok tidak dalam mode ignored'
	);
	assert.equal(beforeInv.duplicateTransactions, 0, 'D1 sudah memiliki transaksi duplikat');
	assert.equal(beforeInv.orphanDetails, 0, 'D1 sudah memiliki detail orphan');
	assert.equal(beforeInv.foreignKeyErrors, 0, 'D1 sudah memiliki pelanggaran FK');

	const applyResult = await applyLegacyImportChunks(client, args.branch, chunks);
	const retryResult = await applyLegacyImportChunks(client, args.branch, chunks);
	assert.equal(retryResult.appliedChunks, 0, 'Retry idempoten seharusnya tidak menulis chunk baru');
	assert.equal(retryResult.skippedHeaders, built.totals.headers);

	const afterInv = await readLiveInvariants(client, args.branch);
	assert.equal(afterInv.activeShifts, 0, 'Shift berubah menjadi aktif setelah impor');
	assert.equal(afterInv.stockPolicy[0]?.mode, 'ignored', 'Kebijakan stok berubah');
	assert.equal(
		afterInv.bahanMutasiCount,
		beforeInv.bahanMutasiCount,
		'Mutasi bahan berubah secara tidak terduga'
	);
	assert.deepEqual(afterInv.bahan, beforeInv.bahan, 'Stok bahan berubah secara tidak terduga');
	assert.equal(afterInv.duplicateTransactions, 0, 'Terjadi duplikasi transaksi');
	assert.equal(afterInv.orphanDetails, 0, 'Terjadi detail orphan');
	assert.equal(afterInv.foreignKeyErrors, 0, 'Terjadi pelanggaran FK');
	assert.equal(afterInv.posImporCount, (beforeInv.posImporCount ?? 0) + built.totals.headers);
	assert.equal(afterInv.bukuKasCount, beforeInv.bukuKasCount + built.totals.headers);
	assert.equal(afterInv.transaksiKasirCount, beforeInv.transaksiKasirCount + built.totals.items);

	// Verify every day in ringkasan_penjualan_harian equals before + delta AND raw buku_kas.
	const beforeByDay = new Map(beforeInv.dailySummary.map((r) => [String(r.tanggal_penjualan), r]));
	const deltaByDay = new Map(built.dailyDelta.map((r) => [r.tanggal_penjualan, r]));
	const afterByDay = new Map(afterInv.dailySummary.map((r) => [String(r.tanggal_penjualan), r]));
	const rawByDay = new Map(afterInv.rawWindowByDay.map((r) => [String(r.tanggal_penjualan), r]));
	const allDates = [
		...new Set([...beforeByDay.keys(), ...deltaByDay.keys(), ...afterByDay.keys()])
	].sort();
	for (const d of allDates) {
		const b = beforeByDay.get(d);
		const delta = deltaByDay.get(d);
		const a = afterByDay.get(d);
		const raw = rawByDay.get(d);
		const expTx = Number(b?.jumlah_transaksi ?? 0) + Number(delta?.jumlah_transaksi ?? 0);
		const expItems = Number(b?.jumlah_item ?? 0) + Number(delta?.jumlah_item ?? 0);
		const expGross = Number(b?.penjualan_kotor ?? 0) + Number(delta?.penjualan_kotor ?? 0);
		const expCash = Number(b?.penjualan_tunai ?? 0) + Number(delta?.penjualan_tunai ?? 0);
		const expNonCash = Number(b?.penjualan_nontunai ?? 0) + Number(delta?.penjualan_nontunai ?? 0);
		assert.equal(Number(a?.jumlah_transaksi ?? 0), expTx, `${d}: jumlah_transaksi mismatch`);
		assert.equal(Number(a?.jumlah_item ?? 0), expItems, `${d}: jumlah_item mismatch`);
		assert.equal(Number(a?.penjualan_kotor ?? 0), expGross, `${d}: penjualan_kotor mismatch`);
		assert.equal(Number(a?.penjualan_tunai ?? 0), expCash, `${d}: penjualan_tunai mismatch`);
		assert.equal(
			Number(a?.penjualan_nontunai ?? 0),
			expNonCash,
			`${d}: penjualan_nontunai mismatch`
		);
		assert.equal(Number(raw?.jumlah_transaksi ?? 0), expTx, `${d}: raw buku_kas tx mismatch`);
		assert.equal(Number(raw?.penjualan_kotor ?? 0), expGross, `${d}: raw buku_kas gross mismatch`);
		assert.equal(Number(raw?.penjualan_tunai ?? 0), expCash, `${d}: raw buku_kas cash mismatch`);
		assert.equal(
			Number(raw?.penjualan_nontunai ?? 0),
			expNonCash,
			`${d}: raw buku_kas non-cash mismatch`
		);
	}

	console.log(
		JSON.stringify(
			{
				mode: 'apply',
				branch: args.branch,
				database: target.name,
				databaseId: target.id,
				snapshotSha256: snapHash,
				applyResult,
				idempotentRetryVerified: retryResult,
				totalsImported: built.totals,
				excludedAlreadyInD1: filtered.excludedHeaderIds.length,
				postImport: {
					bukuKasCount: afterInv.bukuKasCount,
					transaksiKasirCount: afterInv.transaksiKasirCount,
					posImporCount: afterInv.posImporCount,
					activeShifts: afterInv.activeShifts,
					stockPolicy: afterInv.stockPolicy,
					bahanMutasiUnchanged: afterInv.bahanMutasiCount === beforeInv.bahanMutasiCount,
					reconciledDays: allDates.length,
					foreignKeyErrors: afterInv.foreignKeyErrors
				}
			},
			null,
			2
		)
	);
}

const args = parseArgs(process.argv.slice(2));
(args.mode === 'freeze-snapshot' ? freezeSnapshot(args) : runWorkflow(args)).catch((error) => {
	console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`);
	process.exitCode = 1;
});
