// Apply one verified pending Drizzle migration to ONE active production D1
// in a single atomic D1 REST API batch (DDL + d1_migrations insert). Dry-run by default.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadActiveBackupInventory, loadAllowlistedEnv } from './d1-backup.mjs';
import {
	applySingleMigrationD1,
	catalogPreconditions,
	catalogTriggerPreconditions,
	reportIndexPreconditions
} from '../src/lib/server/branchD1Migration.ts';
import { createD1RestClient } from '../src/lib/server/legacyD1Import.ts';

export function parseArgs(argv) {
	const out = {
		branch: null,
		migration: null,
		activeInventory: null,
		apply: false
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--') continue;
		if (arg === '--apply') {
			out.apply = true;
			continue;
		}
		const val = argv[++i];
		if (!val || val.startsWith('--')) throw new Error(`Nilai ${arg} wajib diisi`);
		if (arg === '--branch') out.branch = val;
		else if (arg === '--migration') out.migration = val;
		else if (arg === '--active-inventory') out.activeInventory = val;
		else throw new Error(`Argumen tidak dikenal: ${arg}`);
	}
	if (!['samarinda', 'balikpapan', 'berau'].includes(out.branch)) {
		throw new Error('--branch wajib samarinda, balikpapan, atau berau');
	}
	if (out.branch === 'balikpapan' && !catalogMigrations.includes(out.migration)) {
		throw new Error('Balikpapan hanya didukung untuk migrasi 0057, 0058, 0059, dan 0060');
	}
	if (!out.activeInventory) throw new Error('--active-inventory wajib diisi');
	if (!out.migration) throw new Error('--migration wajib diisi secara eksplisit');
	return out;
}

const catalogChecks = [
	'EXPLAIN INSERT INTO produk DEFAULT VALUES',
	'EXPLAIN UPDATE produk SET id = id',
	'EXPLAIN INSERT INTO resep_produk DEFAULT VALUES',
	'EXPLAIN UPDATE resep_produk SET id = id',
	'EXPLAIN DELETE FROM resep_produk'
];
const catalogMigrations = [
	'0057_kiosk_catalog_projection.sql',
	'0058_kiosk_product_photo.sql',
	'0059_antrean_laporan_indexes.sql',
	'0060_kiosk_recipe_projection.sql'
];

function canonicalSql(sql) {
	return String(sql)
		.split(/('(?:''|[^'])*')/)
		.map((part, index) => (index % 2 ? part : part.replace(/\s+/g, ' ')))
		.join('')
		.trim()
		.replace(/;$/, '');
}

export async function verifyCatalogSchema(client, ledger) {
	for (const name of ['0050_kiosk_inventory_fence.sql', ...catalogMigrations])
		loadVerifiedMigration(name);
	for (const sql of catalogChecks) await client.query(sql);
	const definitions = await client.query(
		"SELECT name, sql FROM sqlite_master WHERE name IN ('kiosk_inventory_produk_insert','kiosk_inventory_produk_update','kiosk_inventory_resep_produk_insert','kiosk_inventory_resep_produk_update','kiosk_inventory_resep_produk_delete','idx_buku_kas_pos_done_recent','idx_buku_kas_manual_wita')"
	);
	const actual = new Map(definitions.map(({ name, sql }) => [name, canonicalSql(sql)]));
	const has57 = ledger.includes(catalogMigrations[0]);
	const has58 = ledger.includes(catalogMigrations[1]);
	const has59 = ledger.includes(catalogMigrations[2]);
	const triggerFile = (name) =>
		name.endsWith('_insert')
			? has57
				? catalogMigrations[0]
				: '0050_kiosk_inventory_fence.sql'
			: has58
				? catalogMigrations[1]
				: has57
					? catalogMigrations[0]
					: '0050_kiosk_inventory_fence.sql';
	const has60 = ledger.includes(catalogMigrations[3]);
	const resepFile = has60 ? catalogMigrations[3] : '0050_kiosk_inventory_fence.sql';
	const fenceTriggers = [
		...['kiosk_inventory_produk_insert', 'kiosk_inventory_produk_update'].map((name) => [
			name,
			triggerFile(name)
		]),
		...['insert', 'update', 'delete'].map((action) => [
			`kiosk_inventory_resep_produk_${action}`,
			resepFile
		])
	];
	for (const [name, file] of fenceTriggers) {
		const source = readFileSync(resolve('drizzle', file), 'utf8');
		const match = source.match(new RegExp(`CREATE TRIGGER ${name}\\b[\\s\\S]*?\\bEND;`));
		assert.ok(match, `Definisi ${name} tidak ditemukan dalam migrasi`);
		assert.equal(actual.get(name), canonicalSql(match[0]), `Definisi trigger ${name} tidak cocok`);
	}
	const source59 = readFileSync(resolve('drizzle', catalogMigrations[2]), 'utf8');
	for (const name of ['idx_buku_kas_pos_done_recent', 'idx_buku_kas_manual_wita']) {
		if (!has59) {
			assert.ok(!actual.has(name), `Indeks ${name} sudah ada tanpa ledger`);
			continue;
		}
		const match = source59.match(new RegExp(`CREATE INDEX ${name}\\b[\\s\\S]*?;`));
		assert.ok(match, `Definisi ${name} tidak ditemukan`);
		assert.equal(actual.get(name), canonicalSql(match[0]), `Definisi indeks ${name} tidak cocok`);
	}
	return definitions.filter(({ name }) => fenceTriggers.some(([trigger]) => trigger === name));
}

function loadVerifiedMigration(migrationName) {
	const journal = JSON.parse(readFileSync(resolve('drizzle/meta/_journal.json'), 'utf8'));
	const manifest = JSON.parse(readFileSync(resolve('drizzle/meta/manifest.json'), 'utf8'));
	const ordered = journal.entries.map((entry) => `${entry.tag}.sql`);
	const idx = ordered.indexOf(migrationName);
	assert.ok(idx >= 0, `Migrasi tidak ditemukan di journal: ${migrationName}`);
	const sqlText = readFileSync(resolve('drizzle', migrationName), 'utf8');
	const hash = createHash('sha256').update(sqlText.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
	assert.equal(hash, manifest[migrationName], `Checksum ${migrationName} tidak cocok manifest`);
	return { sqlText, expectedPrefix: ordered.slice(0, idx) };
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const { sqlText, expectedPrefix } = loadVerifiedMigration(args.migration);
	const items = await loadActiveBackupInventory(args.activeInventory);
	const target = items.find((item) => item.name === `zatiaraspos-${args.branch}`);
	assert.ok(target, `Target D1 ${args.branch} tidak ditemukan di inventaris`);
	const env = await loadAllowlistedEnv(target.tokenEnvFile, [target.tokenEnvKey], {
		processEnv: {}
	});
	const token = env[target.tokenEnvKey];
	assert.ok(token, `Token D1 ${args.branch} tidak tersedia`);

	// 1. Verify Cloudflare D1 identity.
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
		`${args.branch}: identitas D1 tidak cocok`
	);

	const client = createD1RestClient({
		accountId: target.accountId,
		databaseId: target.id,
		token
	});

	// 2. Verify shift is closed and stock_policy is recorded (read-only).
	const [shiftRow] = await client.query(
		'SELECT count(*) AS active_shifts FROM sesi_toko WHERE cabang_id = ? AND is_active = 1',
		[args.branch]
	);
	assert.equal(Number(shiftRow?.active_shifts), 0, `${args.branch}: shift masih aktif`);
	const ledgerRows = await client.query('SELECT name FROM d1_migrations ORDER BY id');
	const ledger = ledgerRows.map((row) => String(row.name));
	const alreadyApplied =
		ledger.length === expectedPrefix.length + 1 &&
		ledger.at(-1) === args.migration &&
		expectedPrefix.every((name, idx) => ledger[idx] === name);
	const pending =
		ledger.length === expectedPrefix.length &&
		expectedPrefix.every((name, idx) => ledger[idx] === name);
	assert.ok(alreadyApplied || pending, 'Ledger tidak cocok dengan urutan migrasi yang diminta');
	const catalogDefinitions = catalogMigrations.includes(args.migration)
		? await verifyCatalogSchema(client, ledger)
		: [];
	if (catalogMigrations.includes(args.migration)) {
		for (const condition of catalogPreconditions()) await client.query(condition.sql);
	}
	if (args.migration === catalogMigrations[2]) {
		for (const condition of reportIndexPreconditions()) await client.query(condition.sql);
	}
	assert.deepEqual(await client.query('PRAGMA foreign_key_check'), [], 'Foreign key tidak valid');

	if (!args.apply) {
		console.log(
			JSON.stringify(
				{
					mode: 'dry-run',
					branch: args.branch,
					database: target.name,
					databaseId: target.id,
					migration: args.migration,
					activeShifts: 0,
					latestMigration: ledger.at(-1) ?? null,
					alreadyApplied,
					readyToApply: pending
				},
				null,
				2
			)
		);
		return;
	}

	const outcome = await applySingleMigrationD1(client, {
		migrationName: args.migration,
		sqlText,
		expectedPrefix,
		preconditions: [
			{
				sql: 'SELECT CASE WHEN EXISTS (SELECT 1 FROM sesi_toko WHERE cabang_id = ? AND is_active = 1) THEN abs(-9223372036854775808) ELSE 0 END',
				params: [args.branch]
			},
			{
				sql: 'SELECT CASE WHEN (SELECT json_group_array(name) FROM (SELECT name FROM d1_migrations ORDER BY id)) = ? THEN 0 ELSE abs(-9223372036854775808) END',
				params: [JSON.stringify(expectedPrefix)]
			},
			...(catalogMigrations.includes(args.migration)
				? [...catalogPreconditions(), ...catalogTriggerPreconditions(catalogDefinitions)]
				: []),
			...(args.migration === catalogMigrations[2] ? reportIndexPreconditions() : [])
		],
		postconditions: catalogMigrations.includes(args.migration)
			? catalogChecks.map((sql) => ({ sql }))
			: []
	});
	if (catalogMigrations.includes(args.migration)) {
		const after = await client.query('SELECT name FROM d1_migrations ORDER BY id');
		assert.deepEqual(
			after.map((row) => String(row.name)),
			[...expectedPrefix, args.migration],
			'Ledger berubah setelah migrasi'
		);
		await verifyCatalogSchema(
			client,
			after.map((row) => String(row.name))
		);
	}
	assert.deepEqual(
		await client.query('PRAGMA foreign_key_check'),
		[],
		'Foreign key tidak valid setelah migrasi'
	);

	// 3. Readback schema objects for 0056. Report catalog objects for later versions.
	const objects = catalogMigrations.includes(args.migration)
		? await client.query(
				"SELECT type, name FROM sqlite_master WHERE name IN ('kiosk_inventory_produk_insert','kiosk_inventory_produk_update','kiosk_inventory_resep_produk_insert','kiosk_inventory_resep_produk_update','kiosk_inventory_resep_produk_delete','idx_buku_kas_pos_done_recent','idx_buku_kas_manual_wita') ORDER BY name"
			)
		: await client.query(
				"SELECT type, name FROM sqlite_master WHERE name IN ('pos_impor_supabase','trg_buku_kas_stock_policy_guard','pos_impor_block_void') ORDER BY name"
			);
	console.log(
		JSON.stringify(
			{
				mode: 'apply',
				branch: args.branch,
				database: target.name,
				databaseId: target.id,
				migration: args.migration,
				...outcome,
				verifiedObjects: objects
			},
			null,
			2
		)
	);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main().catch((error) => {
		console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	});
}
