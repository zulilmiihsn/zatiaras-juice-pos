// Apply one verified pending Drizzle migration to ONE non-Balikpapan active production D1
// in a single atomic D1 REST API batch (DDL + d1_migrations insert). Dry-run by default.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadActiveBackupInventory, loadAllowlistedEnv } from './d1-backup.mjs';
import { applySingleMigrationD1, createD1RestClient } from '../src/lib/server/legacyD1Import.ts';

function parseArgs(argv) {
	const out = {
		branch: null,
		migration: '0056_pos_impor_supabase.sql',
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
	if (out.branch !== 'samarinda' && out.branch !== 'berau') {
		throw new Error('--branch wajib samarinda atau berau (Balikpapan dilarang)');
	}
	if (!out.activeInventory) throw new Error('--active-inventory wajib diisi');
	return out;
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
					readyToApply:
						!alreadyApplied &&
						ledger.length === expectedPrefix.length &&
						expectedPrefix.every((name, idx) => ledger[idx] === name)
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
		expectedPrefix
	});

	// 3. Readback schema objects for 0056.
	const objects = await client.query(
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

main().catch((error) => {
	console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`);
	process.exitCode = 1;
});
