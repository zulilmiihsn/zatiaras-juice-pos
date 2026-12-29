import { createHash } from 'node:crypto';
import {
	validateBukuKasBusiness,
	validateTransaksiKasirBusiness,
	validTimestamp
} from './restore-archive-validators.mjs';
import {
	ARCHIVE_VERSION_CONTRACT,
	SUPPORTED_ARCHIVE_VERSIONS,
	validateArchive,
	validateRestoreRelationships
} from './restore-archive-relationships.mjs';

export {
	ARCHIVE_VERSION_CONTRACT,
	SUPPORTED_ARCHIVE_VERSIONS,
	validateArchive,
	validateBukuKasBusiness,
	validateRestoreRelationships,
	validateTransaksiKasirBusiness
};

/** @typedef {Record<string, unknown>} Row */
/** @typedef {{meta: {schema_version?: number, archive_id?: string, id?: string, branch?: string, counts?: {buku_kas: number, transaksi_kasir: number}}, buku_kas: Row[], transaksi_kasir?: Row[]}} Archive */

/** @param {string[]} argv */
export function parseRestoreArgs(argv) {
	const flags = argv[0]?.startsWith('--') ? argv : argv.slice(2);
	/** @type {Map<string,string>} */ const values = new Map();
	/** @type {Set<string>} */ const modes = new Set();
	for (let i = 0; i < flags.length; i++) {
		const flag = flags[i];
		if (['--file', '--binding', '--expect-sha256', '--chunk-rows', '--persist-to'].includes(flag)) {
			const value = flags[++i];
			if (!value || value.startsWith('--') || values.has(flag))
				throw new Error(`Nilai ${flag} wajib tunggal`);
			values.set(flag, value);
		} else if (['--apply', '--dry-run', '--remote', '--local'].includes(flag)) modes.add(flag);
		else throw new Error(`Argumen tidak diizinkan: ${flag}`);
	}
	if (
		(modes.has('--apply') && modes.has('--dry-run')) ||
		(modes.has('--remote') && modes.has('--local')) ||
		(modes.has('--remote') && values.has('--persist-to'))
	)
		throw new Error('Mode restore bertentangan');
	return {
		file: values.get('--file') ?? null,
		apply: modes.has('--apply'),
		remote: modes.has('--remote'),
		binding: values.get('--binding') ?? null,
		expectSha256: values.get('--expect-sha256') ?? null,
		chunkRows: values.get('--chunk-rows') ?? null,
		persistTo: values.get('--persist-to') ?? null
	};
}

/** @param {string} content */
export function sha256Hex(content) {
	return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** @param {unknown} value */
export function sqlVal(value) {
	if (value === null || value === undefined) return 'NULL';
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) throw new Error('Non-finite archive number');
		return String(value);
	}
	if (typeof value === 'boolean') return value ? '1' : '0';
	return `'${String(value).replace(/'/g, "''")}'`;
}

// Compare all restored business values. Operational revision/token and updated_at
// are not transaction content; legacy missing values use the same defaults as INSERT.
export const BK_FIELDS = [
	'cabang_id',
	'waktu',
	'sumber',
	'tipe',
	'jenis',
	'nominal',
	'jumlah',
	'deskripsi',
	'nama_pelanggan',
	'metode_bayar',
	'transaction_id',
	'idempotency_key',
	'request_fingerprint',
	'receipt_snapshot',
	'nomor_harian',
	'tanggal_nomor',
	'stock_policy_mode',
	'stock_policy_revision',
	'stock_replay_disposition',
	'preparation_state',
	'preparation_revision',
	'preparation_started_at',
	'preparation_completed_at',
	'preparation_completed_by',
	'id_sesi_toko',
	'created_at'
];
export const TK_FIELDS = [
	'cabang_id',
	'buku_kas_id',
	'produk_id',
	'nama_kustom',
	'jumlah',
	'nominal',
	'harga',
	'nama_produk',
	'harga_dasar',
	'total_tambahan',
	'snapshot_tambahan',
	'gula',
	'es',
	'catatan',
	'snapshot_hpp',
	'nominal_hpp',
	'transaction_id',
	'created_at'
];
/** @type {Record<string, true>} */
const NUMERIC_FIELDS = {
	nominal: true,
	jumlah: true,
	harga: true,
	harga_dasar: true,
	total_tambahan: true,
	nominal_hpp: true,
	preparation_revision: true,
	nomor_harian: true,
	stock_policy_revision: true
};

/** @param {Row} row @param {string} field */
function fieldValue(row, field) {
	let value = row[field];
	if (value === undefined || value === null) {
		if (field === 'preparation_revision') return 0;
		if (['total_tambahan', 'nominal_hpp'].includes(field)) return 0;
		return null;
	}
	return NUMERIC_FIELDS[field] ? Number(value) : value;
}

/** @param {Row[]} snapshotRows @param {Map<string, Row>} existingById @param {string[]} fields */
export function diffAgainstExisting(snapshotRows, existingById, fields) {
	/** @type {Row[]} */ const skip = [];
	/** @type {{id: unknown, expected: Row, actual: Row}[]} */ const conflict = [];
	/** @type {Row[]} */ const insert = [];
	for (const row of snapshotRows) {
		const current = existingById.get(String(row.id));
		if (!current) insert.push(row);
		else if (fields.every((field) => fieldValue(current, field) === fieldValue(row, field)))
			skip.push(row);
		else conflict.push({ id: row.id, expected: row, actual: current });
	}
	return { skip, conflict, insert };
}

/**
 * Rencana restore murni: validasi penuh seluruh arsip sebelum SQL
 * apa pun dirakit. Satu-satunya perakit SQL adalah buildRestoreChunks.
 */
/** @param {Archive} archive @param {{sha256?: string, now?: string}} opts */
export function planRestore(archive, opts = {}) {
	const validated = validateArchive(archive);
	if (!validated.ok) throw new Error(validated.errors.join('; '));
	const { branch, buku_kas, transaksi_kasir } = validated;
	const archiveId = archive.meta.archive_id || archive.meta.id || '';
	const now = opts.now || new Date().toISOString();
	return { branch, archiveId, now, sha256: opts.sha256 || null, buku_kas, transaksi_kasir };
}

/** Staging is resumable; ONLY final.statements may mutate live tables, in one atomic batch.
 * @param {Archive} archive @param {{sha256?: string, now?: string}} opts @param {number} maxRows */
export function buildRestoreChunks(archive, opts = {}, maxRows = DEFAULT_RESTORE_CHUNK_ROWS) {
	const plan = planRestore(archive, opts);
	const { branch, archiveId, now, buku_kas, transaksi_kasir } = plan;
	if (!Number.isSafeInteger(maxRows) || maxRows < 1 || !validTimestamp(now))
		throw new Error('Konfigurasi staging tidak valid');
	const digest = opts.sha256 ?? sha256Hex(JSON.stringify(archive));
	if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Digest archive tidak valid');
	const jobId = sha256Hex(JSON.stringify([branch, archiveId]));
	const job = `id=${sqlVal(jobId)} AND cabang_id=${sqlVal(branch)} AND sha256=${sqlVal(digest)}`;
	const active = `EXISTS (SELECT 1 FROM archive_restore_jobs WHERE ${job} AND status='staging')`;
	// Every staging query is gated by the scoped parent job; children share its branch.
	const rowsWhere = `r.job_id=${sqlVal(jobId)}`;
	/** @param {string} condition @param {string} reason */
	const guard = (condition, reason) =>
		`SELECT CASE WHEN (${condition}) THEN 1 ELSE json(${sqlVal(reason)}) END;`;
	const init = [
		`INSERT INTO archive_restore_jobs(id,cabang_id,archive_id,sha256,expected_bk,expected_tk,status,created_at) VALUES(${sqlVal(jobId)},${sqlVal(branch)},${sqlVal(archiveId)},${sqlVal(digest)},${buku_kas.length},${transaksi_kasir.length},'staging',${sqlVal(now)}) ON CONFLICT DO NOTHING;`,
		guard(
			`EXISTS (SELECT 1 FROM archive_restore_jobs WHERE ${job} AND archive_id=${sqlVal(archiveId)} AND expected_bk=${buku_kas.length} AND expected_tk=${transaksi_kasir.length})`,
			'RESTORE_SOURCE_CONFLICT'
		)
	];
	/** @param {string} table @param {string[]} fields @param {Row[]} rows */
	const staged = (table, fields, rows) =>
		rows.map((row) => ({
			kind: table,
			row_id: String(row.id),
			data_json: JSON.stringify({
				id: String(row.id),
				...Object.fromEntries(
					fields.map((field) => [field, field === 'cabang_id' ? branch : fieldValue(row, field)])
				),
				updated_at: row.updated_at ?? null
			})
		}));
	const entries = [
		...staged('buku_kas', BK_FIELDS, buku_kas),
		...staged('transaksi_kasir', TK_FIELDS, transaksi_kasir)
	];
	/** @type {Array<{index: number, rows: number, sql: string, statements: string[]}>} */ const chunks =
		[];
	/** @param {typeof entries} batch */
	function flush(batch) {
		// Force the bounded input outermost; scanning all staged rows per input row is quadratic.
		const render = () => {
			const input = `json_each(${sqlVal(JSON.stringify(batch))})`;
			const statements = [
				...init,
				guard(
					`NOT (${active}) OR NOT EXISTS (SELECT 1 FROM ${input} x CROSS JOIN archive_restore_rows r WHERE ${rowsWhere} AND r.kind=json_extract(x.value,'$.kind') AND r.row_id=json_extract(x.value,'$.row_id') AND r.data_json IS NOT json_extract(x.value,'$.data_json'))`,
					'RESTORE_STAGE_CONFLICT'
				),
				`INSERT INTO archive_restore_rows(job_id,kind,row_id,data_json) SELECT ${sqlVal(jobId)},json_extract(value,'$.kind'),json_extract(value,'$.row_id'),json_extract(value,'$.data_json') FROM ${input} WHERE ${active} ON CONFLICT DO NOTHING;`
			];
			assertRestoreSqlBudget(statements);
			return statements;
		};
		render(); // Check every phase before any caller can start staging, without retaining its SQL.
		chunks.push({
			index: chunks.length,
			rows: batch.length,
			get statements() {
				return render();
			},
			get sql() {
				return render().join('\n');
			}
		});
	}
	/** @type {typeof entries} */ let batch = [];
	let bytes = 0;
	for (const entry of entries) {
		const size = Buffer.byteLength(sqlVal(JSON.stringify(entry)), 'utf8') + 2;
		if (size > MAX_RESTORE_SQL_BYTES - 4096)
			throw new Error(
				'RESTORE_BUDGET_BLOCKED: satu row melampaui budget staging; review ADR/owner, jangan partial apply'
			);
		if (batch.length && (batch.length >= maxRows || bytes + size > MAX_RESTORE_SQL_BYTES - 4096)) {
			flush(batch);
			batch = [];
			bytes = 0;
		}
		batch.push(entry);
		bytes += size;
	}
	if (batch.length || !chunks.length) flush(batch);
	/** @param {string} table */
	const source = (table) =>
		`archive_restore_rows r WHERE ${rowsWhere} AND r.kind=${sqlVal(table)} AND ${active}`;
	/** @type {Array<[string, string[]]>} */ const tables = [
		['buku_kas', BK_FIELDS],
		['transaksi_kasir', TK_FIELDS]
	];
	/** @param {string} field */ const value = (field) => `json_extract(r.data_json, '$.${field}')`;
	const final = [
		init[1],
		guard(
			`NOT (${active}) OR ((SELECT COUNT(*) FROM ${source('buku_kas')})=${buku_kas.length} AND (SELECT COUNT(*) FROM ${source('transaksi_kasir')})=${transaksi_kasir.length})`,
			'RESTORE_STAGE_INCOMPLETE'
		),
		guard(
			`NOT (${active}) OR NOT EXISTS (SELECT 1 FROM archive_jobs WHERE id=${sqlVal(archiveId)} AND cabang_id=${sqlVal(branch)} AND status NOT IN ('completed','restored'))`,
			'RESTORE_ARCHIVE_BUSY'
		)
	];
	for (const [table, fields] of tables) {
		final.push(
			guard(
				`NOT EXISTS (SELECT 1 FROM archive_restore_rows r JOIN ${table} t ON t.id=r.row_id WHERE ${rowsWhere} AND r.kind=${sqlVal(table)} AND ${active} AND NOT (${fields.map((field) => `t.${field} IS ${value(field)}`).join(' AND ')}))`,
				`RESTORE_CONFLICT:${table}`
			)
		);
	}
	final.push(
		guard(
			`NOT EXISTS (SELECT 1 FROM ${source('buku_kas')} AND ${value('sumber')}='pos' AND NOT EXISTS (SELECT 1 FROM ringkasan_penjualan_harian s WHERE s.cabang_id=${sqlVal(branch)} AND s.tanggal_penjualan=date(datetime(${value('waktu')},'+8 hours'))))`,
			'RESTORE_MISSING_POS_SUMMARY'
		)
	);
	final.push(
		guard(
			`NOT EXISTS (SELECT 1 FROM archive_restore_rows r CROSS JOIN archive_restore_rows h ON h.job_id=r.job_id AND h.kind='buku_kas' AND h.row_id=${value('buku_kas_id')} WHERE ${rowsWhere} AND r.kind='transaksi_kasir' AND ${active} AND json_extract(h.data_json,'$.sumber')='pos' AND NOT EXISTS (SELECT 1 FROM penjualan_produk_harian s WHERE s.cabang_id=${sqlVal(branch)} AND s.tanggal_penjualan=date(datetime(COALESCE(${value('created_at')},json_extract(h.data_json,'$.waktu')),'+8 hours')) AND s.produk_id=COALESCE(${value('produk_id')},'custom:'||${value('nama_produk')})))`,
			'RESTORE_MISSING_PRODUCT_SUMMARY'
		)
	);
	final.push(
		`DELETE FROM ringkasan_kas_arsip_harian WHERE cabang_id=${sqlVal(branch)} AND archive_id=${sqlVal(archiveId)} AND ${active};`
	);
	for (const [table, fields] of tables) {
		const marker = table === 'buku_kas' ? ',restored_from_archive' : '';
		final.push(
			`INSERT INTO ${table}(id,${fields.join(',')},updated_at${marker}) SELECT r.row_id,${fields.map(value).join(',')},COALESCE(${value('updated_at')},(SELECT created_at FROM archive_restore_jobs WHERE ${job}))${marker ? ',1' : ''} FROM ${source(table)} AND NOT EXISTS (SELECT 1 FROM ${table} t WHERE t.id=r.row_id);`
		);
	}
	final.push(
		`INSERT INTO pos_nomor_harian(cabang_id,tanggal,terakhir) SELECT ${sqlVal(branch)},${value('tanggal_nomor')},MAX(${value('nomor_harian')}) FROM ${source('buku_kas')} AND ${value('sumber')}='pos' AND ${value('nomor_harian')} IS NOT NULL GROUP BY ${value('tanggal_nomor')} ON CONFLICT(cabang_id,tanggal) DO UPDATE SET terakhir=MAX(pos_nomor_harian.terakhir,excluded.terakhir);`
	);
	final.push(
		`INSERT INTO pengaturan(id,cabang_id,kunci,nilai,updated_at) SELECT ${sqlVal(jobId)},${sqlVal(branch)},${sqlVal('archive_restore_' + archiveId)},json_object('archive_id',${sqlVal(archiveId)},'sha256',${sqlVal(digest)},'restored_at',created_at),created_at FROM archive_restore_jobs WHERE ${job} AND status='staging' ON CONFLICT(cabang_id,kunci) DO UPDATE SET nilai=excluded.nilai,updated_at=excluded.updated_at;`
	);
	final.push(
		`UPDATE archive_jobs SET status='restored',updated_at=(SELECT created_at FROM archive_restore_jobs WHERE ${job}) WHERE cabang_id=${sqlVal(branch)} AND id=${sqlVal(archiveId)} AND status='completed' AND ${active};`
	);
	final.push(
		`UPDATE archive_restore_jobs SET status='completed',committed_at=created_at WHERE ${job} AND status='staging';`
	);
	final.push(
		`DELETE FROM archive_restore_rows WHERE job_id=${sqlVal(jobId)} AND EXISTS (SELECT 1 FROM archive_restore_jobs WHERE ${job} AND status='completed');`
	);
	assertRestoreSqlBudget(final);
	return {
		chunks,
		totalRows: entries.length,
		branch,
		archiveId,
		jobId,
		sha256: digest,
		final: { statements: final, sql: final.join('\n') }
	};
}

export const MAX_RESTORE_SQL_BYTES = 90_000;
/** @param {string[]} statements */
function assertRestoreSqlBudget(statements) {
	if (statements.some((sql) => Buffer.byteLength(sql, 'utf8') > MAX_RESTORE_SQL_BYTES))
		throw new Error('RESTORE_BUDGET_BLOCKED: SQL melampaui budget; review ADR/owner');
}

/** Default baris per chunk: jauh di bawah batas variabel SQLite (999) dan budget batch D1. */
/** @type {number} */
export const DEFAULT_RESTORE_CHUNK_ROWS = 100;
