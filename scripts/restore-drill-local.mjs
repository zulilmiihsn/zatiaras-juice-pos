#!/usr/bin/env node
/** Read-only source -> disposable SQLite/workerd. Never a production restore command. */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { verifyManifest, canonicalizeExternalPath } from './d1-backup.mjs';
import { BRANCH_GROUPS } from '../src/lib/server/branchResolver.ts';
import {
	validateBukuKasBusiness,
	validateTransaksiKasirBusiness,
	validateRestoreRelationships
} from './restore-archive-lib.mjs';
import {
	assertSafeDrillSql,
	canonicalSql,
	decodeVerifiedSql,
	DRILL_SCHEMA_SQL,
	DRILL_TABLE_SQL,
	drillDatabaseIdentity,
	drillIdentifier,
	drillSha256,
	failDrill,
	loadDrillBaseline,
	loadDrillContract,
	validateDrillBaseline
} from './restore-drill-baseline.mjs';

/** Shared with d1-live-baseline: captureDrillParity issues exactly these statement shapes. */
export {
	assertSafeDrillSql,
	canonicalSql,
	decodeVerifiedSql,
	DRILL_TABLE_SQL,
	drillDatabaseIdentity,
	drillIdentifier,
	loadDrillBaseline,
	loadDrillContract,
	validateDrillBaseline
};

/** Shared immutable source boundary for destructive consumers; no target calls or mutation here. */
export async function verifyRecoverySource(
	{ binding, file, backupManifest, baselineFile, baselineSha256, expectedMigration },
	capture = () => undefined
) {
	let sqlFile;
	let entry;
	if (backupManifest) {
		const verified = await verifyManifest(backupManifest, { requireComplete: true });
		entry = verified.manifest.shards.find((shard) => shard.binding === binding);
		if (!entry) throw new Error('Manifest tidak memuat shard target');
		sqlFile = join(dirname(verified.manifestPath), entry.file);
	} else sqlFile = await canonicalizeExternalPath(file, { mustExist: true });
	const bytes = readFileSync(sqlFile);
	if (entry && (bytes.byteLength !== entry.bytes || drillSha256(bytes) !== entry.sha256))
		throw new Error('Source berubah setelah manifest verification');
	const sql = decodeVerifiedSql(sqlFile, bytes);
	const reference = baselineFile
		? await canonicalizeExternalPath(baselineFile, { mustExist: true })
		: null;
	const options = loadDrillBaseline(reference, baselineSha256, bytes, binding, expectedMigration);
	const mem = new DatabaseSync(':memory:');
	try {
		mem.exec('PRAGMA foreign_keys=OFF;');
		mem.exec(sql);
		const adapter = sqliteAdapter(mem);
		const report = await checkDrillDatabase(adapter, 'full', options);
		return {
			sqlFile,
			sql,
			tables: report.tables.length,
			capture: await capture(mem),
			target: report.target
		};
	} catch (error) {
		throw new Error(`Drill sumber gagal, recovery ditolak: ${error.message}`, { cause: error });
	} finally {
		mem.close();
	}
}

/** Sync and async adapters share the same checker; callers MUST await it. */
export async function checkDrillDatabase(adapter, scope = 'full', options = {}) {
	const contract = loadDrillContract(options.expectedMigration);
	const tables = (await adapter.all(DRILL_TABLE_SQL)).map((row) => String(row.name));
	const checks = [];
	for (const table of contract.tables) {
		if (!tables.includes(table)) failDrill('schema', `tabel aplikasi hilang: ${table}`);
		const have = new Set(
			(await adapter.all(`PRAGMA table_info(${drillIdentifier(table)})`)).map((c) => String(c.name))
		);
		const missing = contract.columns[table].filter((c) => !have.has(c));
		if (missing.length) failDrill('schema', `${table} kolom hilang: ${missing.join(', ')}`);
	}
	const actual = new Map(
		(await adapter.all(DRILL_SCHEMA_SQL)).map((row) => [
			`${row.type}:${row.name}`,
			canonicalSql(row.sql)
		])
	);
	for (const object of contract.objects) {
		if (actual.get(object.key) !== object.sql)
			failDrill('schema', `definisi/constraint hilang atau berbeda: ${object.key}`);
	}
	if (!tables.includes('d1_migrations')) failDrill('migrasi', 'ledger d1_migrations hilang');
	const migrated = (await adapter.all('SELECT name FROM d1_migrations ORDER BY id')).map((row) =>
		String(row.name)
	);
	if (JSON.stringify(migrated) !== JSON.stringify(contract.files))
		failDrill('migrasi', 'ledger tidak cocok target migrasi');
	checks.push({
		name: 'schema',
		detail: `${contract.tables.length} tabel aplikasi lengkap; target ${contract.target}`
	});
	checks.push({ name: 'migrasi', detail: `${migrated.length} migrasi sesuai manifest` });
	if (scope === 'full') {
		for (const pragma of ['integrity_check', 'quick_check']) {
			const result = await adapter.all(`PRAGMA ${pragma}`);
			if (result.length !== 1 || String(result[0][pragma]).toLowerCase() !== 'ok')
				failDrill(pragma, 'integritas SQLite tidak sehat');
			checks.push({ name: pragma, detail: 'ok' });
		}
		if ((await adapter.all('PRAGMA foreign_key_check')).length)
			failDrill('foreign-key', 'referensi FK deklaratif tidak sehat');
	}
	// D1 enforces declared FKs. Legacy relations without FKs still need branch-aware detectors.
	const zeroChecks = [
		[
			'orphan',
			`SELECT COUNT(*) AS n FROM transaksi_kasir t LEFT JOIN buku_kas b ON b.id=t.buku_kas_id AND b.cabang_id=t.cabang_id WHERE b.id IS NULL`,
			'transaksi_kasir yatim'
		],
		[
			'orphan-mutasi',
			`SELECT COUNT(*) AS n FROM bahan_mutasi m LEFT JOIN bahan b ON b.id=m.bahan_id AND b.cabang_id=m.cabang_id WHERE b.id IS NULL`,
			'bahan_mutasi yatim'
		],
		[
			'stok-negatif',
			`SELECT (SELECT COUNT(*) FROM bahan WHERE stok_saat_ini < 0)+(SELECT COUNT(*) FROM produk WHERE stok < 0) AS n`,
			'stok negatif'
		],
		[
			'nomor-pair',
			`SELECT COUNT(*) AS n FROM buku_kas WHERE (nomor_harian IS NULL) != (tanggal_nomor IS NULL)`,
			'pasangan nomor tidak lengkap'
		],
		[
			'counter',
			`SELECT COUNT(*) AS n FROM (SELECT b.cabang_id,b.tanggal_nomor FROM buku_kas b LEFT JOIN pos_nomor_harian n ON n.cabang_id=b.cabang_id AND n.tanggal=b.tanggal_nomor WHERE b.nomor_harian IS NOT NULL GROUP BY b.cabang_id,b.tanggal_nomor HAVING MAX(n.terakhir) IS NULL OR MAX(n.terakhir) < MAX(b.nomor_harian))`,
			'counter hilang/tertinggal'
		],
		[
			'money',
			`SELECT COUNT(*) AS n FROM buku_kas WHERE nominal < 0 OR nominal > 9007199254740991 OR nominal != CAST(nominal AS INTEGER)`,
			'nominal kas tidak valid'
		]
	];
	for (const [name, sql, reason] of zeroChecks) {
		const count = Number((await adapter.get(sql))?.n);
		if (!Number.isSafeInteger(count) || count !== 0) failDrill(name, reason);
		checks.push({ name, detail: '0 pelanggaran' });
	}
	for (const [table, validate] of [
		['buku_kas', validateBukuKasBusiness],
		['transaksi_kasir', validateTransaksiKasirBusiness]
	]) {
		for (const row of await adapter.all(`SELECT * FROM ${drillIdentifier(table)}`)) {
			const errors = validate(row);
			if (errors.length) failDrill('business', errors.join('; '));
		}
	}
	const relationshipErrors = validateRestoreRelationships(
		await adapter.all('SELECT * FROM buku_kas'),
		await adapter.all('SELECT * FROM transaksi_kasir')
	);
	if (relationshipErrors.length) failDrill('relationships', relationshipErrors.join('; '));
	checks.push({
		name: 'relationships',
		detail: 'header/detail/receipt financial invariants cocok; legacy unknown tidak dikarang'
	});
	checks.push({
		name: 'receipt',
		detail: 'preflight bisnis canonical (angka/tanggal/snapshot totals); NULL legacy tidak dikarang'
	});
	const baseline = validateDrillBaseline(options, contract);
	for (const name of tables) {
		if (!baseline.tables[name])
			failDrill('baseline', 'source memiliki tabel di luar inventory approved');
		const columns = (await adapter.all(`PRAGMA table_info(${drillIdentifier(name)})`)).map(
			(column) => String(column.name)
		);
		if (columns.includes('cabang_id')) {
			const branches = await adapter.all(
				`SELECT DISTINCT cabang_id FROM ${drillIdentifier(name)} WHERE cabang_id IS NOT NULL`
			);
			if (
				branches.some(
					(row) => !BRANCH_GROUPS[options.databaseIdentity.binding].includes(row.cabang_id)
				)
			)
				failDrill('baseline', 'tenant source bukan milik shard target');
		}
	}
	const inventory = await captureDrillParity(adapter);
	const names = Object.keys(inventory).sort();
	if (
		JSON.stringify(names) !== JSON.stringify(Object.keys(baseline.tables).sort()) ||
		names.some(
			(name) =>
				inventory[name].count !== baseline.tables[name].count ||
				inventory[name].sha256 !== baseline.tables[name].sha256
		)
	)
		failDrill('baseline', 'expected counts/field hashes berbeda dari reference approved');
	checks.push({
		name: 'baseline',
		detail: 'approved identity/source digest/migration dan inventory semua tabel cocok'
	});
	const total = Object.values(inventory).reduce((sum, value) => sum + value.count, 0);
	return { tables, total, checks, target: contract.target, baselineVerified: true };
}

/** All fields, including receipt bytes/idempotency/fingerprints, participate in deterministic parity. */
export async function captureDrillParity(adapter) {
	const tables = (await adapter.all(DRILL_TABLE_SQL)).map((row) => String(row.name));
	const parity = {};
	for (const table of tables) {
		const columns = (await adapter.all(`PRAGMA table_info(${drillIdentifier(table)})`))
			.map((row) => String(row.name))
			.sort();
		const rows = await adapter.all(`SELECT * FROM ${drillIdentifier(table)}`);
		const values = rows
			.map((row) =>
				JSON.stringify(
					columns.map((column) => {
						const value = row[column];
						if (ArrayBuffer.isView(value))
							return {
								blob: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex')
							};
						if (value instanceof ArrayBuffer) return { blob: Buffer.from(value).toString('hex') };
						if (Array.isArray(value)) return { blob: Buffer.from(value).toString('hex') };
						return value;
					})
				)
			)
			.sort();
		parity[table] = {
			count: rows.length,
			sha256: createHash('sha256').update(JSON.stringify({ columns, values })).digest('hex')
		};
	}
	return parity;
}

export function assertDrillParity(expected, actual) {
	if (JSON.stringify(expected) !== JSON.stringify(actual))
		failDrill('parity', 'counts/field hashes sumber dan hasil restore berbeda');
}

function sqliteAdapter(db) {
	return { all: (sql) => db.prepare(sql).all(), get: (sql) => db.prepare(sql).get() };
}

/** Tables/indexes first, rows next, triggers last: replaying triggers would double source aggregates. */
export async function copyToD1(mem, db) {
	const objects = mem.prepare(DRILL_SCHEMA_SQL).all();
	for (const type of ['table', 'index']) {
		for (const object of objects.filter((o) => o.type === type)) await db.prepare(object.sql).run();
	}
	for (const { name } of objects.filter((o) => o.type === 'table')) {
		const cols = mem
			.prepare(`PRAGMA table_info(${drillIdentifier(name)})`)
			.all()
			.map((c) => String(c.name));
		const rows = mem.prepare(`SELECT * FROM ${drillIdentifier(name)}`).all();
		const sql = `INSERT INTO ${drillIdentifier(name)} (${cols.map(drillIdentifier).join(',')}) VALUES (${cols.map(() => '?').join(',')})`;
		for (let i = 0; i < rows.length; i += 50) {
			await db.batch(
				rows.slice(i, i + 50).map((row) =>
					db.prepare(sql).bind(
						...cols.map((column) => {
							const value = row[column] ?? null;
							return ArrayBuffer.isView(value)
								? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
								: value;
						})
					)
				)
			);
		}
	}
	for (const object of objects.filter((o) => o.type === 'trigger'))
		await db.prepare(object.sql).run();
}

export async function main(argv = process.argv.slice(2), deps = {}) {
	let file,
		expectedMigration,
		baselineFile,
		baselineSha256,
		binding,
		useD1 = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (
			[
				'--file',
				'--expect-migration',
				'--expect-baseline',
				'--expect-baseline-sha256',
				'--shard'
			].includes(arg)
		) {
			const value = argv[++i];
			if (!value || value.startsWith('--')) throw new Error(`Nilai ${arg} wajib diisi`);
			if (arg === '--file') file = value;
			else if (arg === '--expect-migration') expectedMigration = value;
			else if (arg === '--expect-baseline') baselineFile = value;
			else if (arg === '--expect-baseline-sha256') baselineSha256 = value;
			else binding = value;
		} else if (arg === '--d1') useD1 = true;
		else throw new Error(`Argumen tidak diizinkan: ${arg}`);
	}
	if (!file)
		throw new Error(
			'Usage: --file <backup.sql> --shard <BINDING> --expect-baseline <inventory.json> --expect-baseline-sha256 <approved-hash> [--d1] [--expect-migration <nama.sql>]'
		);
	const bytes = readFileSync(resolve(file));
	const sql = bytes.toString('utf8');
	if (!sql.trim()) throw new Error('File backup kosong');
	assertSafeDrillSql(sql);
	const baselineOptions = loadDrillBaseline(
		baselineFile,
		baselineSha256,
		bytes,
		binding,
		expectedMigration
	);
	const mem = deps.createDatabase ? deps.createDatabase() : new DatabaseSync(':memory:');
	let proxy;
	try {
		mem.exec('PRAGMA foreign_keys=OFF;');
		mem.exec(sql);
		const source = sqliteAdapter(mem);
		let report = await checkDrillDatabase(source, 'full', baselineOptions);
		if (useD1) {
			const before = await captureDrillParity(source);
			const getPlatformProxy = deps.getPlatformProxy ?? (await import('wrangler')).getPlatformProxy;
			proxy = await getPlatformProxy({
				configPath: 'wrangler.pages.jsonc',
				persist: false,
				remoteBindings: false
			});
			const db = proxy.env[binding];
			await copyToD1(mem, db);
			const destination = {
				all: async (query) => (await db.prepare(query).all()).results ?? [],
				get: async (query) => db.prepare(query).first()
			};
			report = await checkDrillDatabase(destination, 'data', baselineOptions);
			assertDrillParity(before, await captureDrillParity(destination));
			report.checks.push({
				name: 'parity',
				detail:
					'all-table counts/field hashes cocok sumber SQLite; termasuk financial/receipt/idempotency'
			});
		}
		for (const check of report.checks) console.log(`- cek ${check.name}: ${check.detail}`);
		console.log(
			`PASS restore drill lokal: ${report.tables.length} tabel, ${report.total} rows (${useD1 ? 'workerd D1' : 'SQLite'}), target ${report.target}`
		);
		return report;
	} finally {
		try {
			if (proxy) await proxy.dispose();
		} finally {
			mem.close();
		}
	}
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
	main().catch((error) => {
		console.error(`Restore drill gagal: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	});
}
