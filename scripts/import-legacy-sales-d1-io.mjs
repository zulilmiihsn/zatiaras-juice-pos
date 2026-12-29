import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
	canonicalizeExternalPath,
	loadActiveBackupInventory,
	loadAllowlistedEnv
} from './d1-backup.mjs';
import { createD1RestClient } from '../src/lib/server/legacyD1Import.ts';
import { readLegacySnapshot } from '../src/lib/server/legacyMigrationSnapshot.ts';

export const SUPABASE_PROJECTS = {
	samarinda: 'qmlzwklzahcfigjpoavz',
	berau: 'ljwgusovgbjgksywiisf'
};

export function sha256(text) {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

export async function freezeSnapshot(args) {
	assert.ok(args.snapshotDir, '--snapshot-dir absolut di luar repo wajib diisi');
	const outDir = await canonicalizeExternalPath(args.snapshotDir, { mustExist: false });
	const env = await loadAllowlistedEnv(args.supabaseEnvFile, ['SUPABASE_ACCESS_TOKEN']);
	const token = env.SUPABASE_ACCESS_TOKEN;
	assert.ok(token, 'SUPABASE_ACCESS_TOKEN tidak tersedia');
	const project = SUPABASE_PROJECTS[args.branch];
	const snapshot = await readLegacySnapshot({ project, token });
	const payload = JSON.stringify({
		schema: 'zatiaraspos-legacy-snapshot-v1',
		branch: args.branch,
		project,
		period: '2026-11-14..2026-12-05 WITA',
		captured_at: new Date().toISOString(),
		snapshot
	});
	const hash = sha256(payload);
	await mkdir(outDir, { recursive: true, mode: 0o700 });
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const snapFile = join(outDir, `supabase-${args.branch}-${stamp}.json`);
	const metaFile = `${snapFile}.sha256.json`;
	await writeFile(snapFile, payload, { flag: 'wx', mode: 0o600 });
	await chmod(snapFile, 0o600).catch(() => undefined);
	await writeFile(
		metaFile,
		JSON.stringify(
			{
				schema: 'zatiaraspos-legacy-snapshot-manifest-v1',
				branch: args.branch,
				project,
				file: snapFile,
				sha256: hash,
				headers: snapshot.headers.length,
				details: snapshot.details.length,
				sessions: snapshot.sessions.length,
				products: snapshot.products.length,
				orphanDetails: snapshot.orphanDetails
			},
			null,
			2
		),
		{ flag: 'wx', mode: 0o600 }
	);
	console.log(
		JSON.stringify(
			{
				mode: 'freeze-snapshot',
				branch: args.branch,
				project,
				snapshotFile: snapFile,
				manifestFile: metaFile,
				sha256: hash,
				headers: snapshot.headers.length,
				details: snapshot.details.length,
				sessions: snapshot.sessions.length,
				products: snapshot.products.length
			},
			null,
			2
		)
	);
}

export async function loadVerifiedSnapshot(snapshotPath, expectedBranch) {
	const canonical = await canonicalizeExternalPath(snapshotPath, { mustExist: true });
	const raw = await readFile(canonical, 'utf8');
	const manifestPath = `${canonical}.sha256.json`;
	const meta = JSON.parse(await readFile(manifestPath, 'utf8'));
	assert.equal(meta.branch, expectedBranch, 'Cabang snapshot tidak cocok');
	assert.equal(sha256(raw), meta.sha256, 'Checksum SHA-256 snapshot tidak cocok');
	const parsed = JSON.parse(raw);
	assert.equal(parsed.branch, expectedBranch);
	assert.equal(parsed.project, SUPABASE_PROJECTS[expectedBranch]);
	return { snapshot: parsed.snapshot, sha256: meta.sha256, file: canonical };
}

export async function connectActiveBranchD1(activeInventory, branch) {
	const items = await loadActiveBackupInventory(activeInventory);
	const target = items.find((item) => item.name === `zatiaraspos-${branch}`);
	assert.ok(target, `D1 ${branch} tidak ditemukan`);
	const env = await loadAllowlistedEnv(target.tokenEnvFile, [target.tokenEnvKey], {
		processEnv: {}
	});
	const token = env[target.tokenEnvKey];
	assert.ok(token, `Token D1 ${branch} tidak tersedia`);
	const infoRes = await fetch(
		`https://api.cloudflare.com/client/v4/accounts/${target.accountId}/d1/database/${target.id}`,
		{
			headers: { authorization: `Bearer ${token}` },
			redirect: 'error',
			signal: AbortSignal.timeout(15_000)
		}
	);
	const infoJson = await infoRes.json();
	assert.ok(
		infoRes.ok &&
			infoJson.success &&
			infoJson.result?.uuid === target.id &&
			infoJson.result?.name === target.name,
		`${branch}: identitas D1 tidak cocok`
	);
	return {
		target,
		client: createD1RestClient({
			accountId: target.accountId,
			databaseId: target.id,
			token
		})
	};
}

export async function readLiveTargetMatches(client, branch, snapshot) {
	const headersById = new Map();
	const ids = snapshot.headers.map((h) => String(h.id));
	const txs = snapshot.headers.map((h) => String(h.transaction_id)).filter(Boolean);
	for (let offset = 0; offset < ids.length; offset += 40) {
		const idSlice = ids.slice(offset, offset + 40);
		const txSlice = txs.slice(offset, offset + 40);
		const idPh = idSlice.map(() => '?').join(',');
		const txPh = txSlice.map(() => '?').join(',');
		const rows = await client.query(
			`SELECT id, transaction_id, nominal, waktu FROM buku_kas WHERE cabang_id = ? AND (id IN (${idPh})${txSlice.length ? ` OR transaction_id IN (${txPh})` : ''})`,
			[branch, ...idSlice, ...txSlice]
		);
		for (const row of rows) {
			headersById.set(String(row.id), {
				id: String(row.id),
				transactionId: row.transaction_id == null ? null : String(row.transaction_id),
				amount: Number(row.nominal),
				time: String(row.waktu)
			});
		}
	}
	const matchedIds = [...headersById.keys()];
	const details = [];
	for (let offset = 0; offset < matchedIds.length; offset += 40) {
		const slice = matchedIds.slice(offset, offset + 40);
		const ph = slice.map(() => '?').join(',');
		const rows = await client.query(
			`SELECT buku_kas_id, produk_id, nama_kustom, jumlah, nominal FROM transaksi_kasir WHERE cabang_id = ? AND buku_kas_id IN (${ph})`,
			[branch, ...slice]
		);
		for (const row of rows) {
			details.push({
				buku_kas_id: String(row.buku_kas_id),
				produk_id: row.produk_id == null ? null : String(row.produk_id),
				nama_kustom: row.nama_kustom == null ? null : String(row.nama_kustom),
				jumlah: Number(row.jumlah),
				nominal: Number(row.nominal)
			});
		}
	}
	return { targetHeaders: [...headersById.values()], targetDetails: details };
}

export async function readLiveInvariants(client, branch) {
	const [
		migs,
		shifts,
		stockPolicy,
		bahanStats,
		mutasiStats,
		bkCount,
		tkCount,
		imporCount,
		dailyRows,
		productSum,
		rawWindow,
		dupTx,
		orphans,
		fkCheck
	] = await Promise.all([
		client.query('SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 3'),
		client.query('SELECT count(*) AS n FROM sesi_toko WHERE cabang_id = ? AND is_active = 1', [
			branch
		]),
		client.query('SELECT mode, revision FROM stock_policy WHERE cabang_id = ?', [branch]),
		client.query(
			'SELECT count(*) AS cnt, coalesce(sum(stok_saat_ini), 0) AS stok_sum FROM bahan WHERE cabang_id = ?',
			[branch]
		),
		client.query('SELECT count(*) AS cnt FROM bahan_mutasi WHERE cabang_id = ?', [branch]),
		client.query('SELECT count(*) AS cnt FROM buku_kas WHERE cabang_id = ?', [branch]),
		client.query('SELECT count(*) AS cnt FROM transaksi_kasir WHERE cabang_id = ?', [branch]),
		client
			.query('SELECT count(*) AS cnt FROM pos_impor_supabase WHERE cabang_id = ?', [branch])
			.catch(() => [{ cnt: null }]),
		client.query(
			"SELECT tanggal_penjualan, jumlah_transaksi, jumlah_item, penjualan_kotor, penjualan_tunai, penjualan_nontunai FROM ringkasan_penjualan_harian WHERE cabang_id = ? AND tanggal_penjualan >= '2026-11-14' AND tanggal_penjualan <= '2026-12-05' ORDER BY tanggal_penjualan",
			[branch]
		),
		client.query(
			"SELECT coalesce(sum(jumlah),0) AS qty, coalesce(sum(penjualan_kotor),0) AS gross, coalesce(sum(penjualan_tunai),0) AS cash, coalesce(sum(penjualan_nontunai),0) AS noncash FROM penjualan_produk_harian WHERE cabang_id = ? AND tanggal_penjualan >= '2026-11-14' AND tanggal_penjualan <= '2026-12-05'",
			[branch]
		),
		client.query(
			"SELECT date(datetime(waktu, '+8 hours')) AS tanggal_penjualan, count(*) AS jumlah_transaksi, coalesce(sum(nominal),0) AS penjualan_kotor, coalesce(sum(CASE WHEN metode_bayar='tunai' THEN nominal ELSE 0 END),0) AS penjualan_tunai, coalesce(sum(CASE WHEN metode_bayar='non-tunai' THEN nominal ELSE 0 END),0) AS penjualan_nontunai FROM buku_kas WHERE cabang_id = ? AND sumber='pos' AND tipe='in' AND jenis='pendapatan_usaha' AND datetime(waktu) >= datetime('2026-11-13 16:00:00') AND datetime(waktu) < datetime('2026-12-05 16:00:00') GROUP BY tanggal_penjualan ORDER BY tanggal_penjualan",
			[branch]
		),
		client.query(
			'SELECT transaction_id, count(*) AS cnt FROM buku_kas WHERE cabang_id = ? AND transaction_id IS NOT NULL GROUP BY transaction_id HAVING count(*) > 1',
			[branch]
		),
		client.query(
			'SELECT count(*) AS cnt FROM transaksi_kasir t WHERE t.cabang_id = ? AND NOT EXISTS (SELECT 1 FROM buku_kas b WHERE b.cabang_id = t.cabang_id AND b.id = t.buku_kas_id)',
			[branch]
		),
		client.query('PRAGMA foreign_key_check')
	]);
	return {
		latestMigration: migs[0]?.name ?? null,
		activeShifts: Number(shifts[0]?.n ?? -1),
		stockPolicy,
		bahan: bahanStats[0],
		bahanMutasiCount: Number(mutasiStats[0]?.cnt ?? -1),
		bukuKasCount: Number(bkCount[0]?.cnt ?? -1),
		transaksiKasirCount: Number(tkCount[0]?.cnt ?? -1),
		posImporCount: imporCount[0]?.cnt === null ? null : Number(imporCount[0]?.cnt),
		dailySummary: dailyRows,
		productDailySum: productSum[0],
		rawWindowByDay: rawWindow,
		duplicateTransactions: dupTx.length,
		orphanDetails: Number(orphans[0]?.cnt ?? -1),
		foreignKeyErrors: fkCheck.length
	};
}
