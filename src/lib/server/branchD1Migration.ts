import type { D1Statement, D1RestClient } from './legacyD1Import';

export function catalogPreconditions(): D1Statement[] {
	return [
		{
			sql: "SELECT CASE WHEN (SELECT count(*) FROM pragma_table_xinfo('produk')) = 16 AND (SELECT count(*) FROM pragma_table_xinfo('produk') WHERE hidden = 0 AND name IN ('id','cabang_id','lacak_stok','lacak_bahan','is_active','gambar','nama','harga','harga_jumbo','stok','kategori_id','tipe','deskripsi','ekstra_ids','created_at','updated_at')) = 16 THEN 0 ELSE abs(-9223372036854775808) END"
		},
		{ sql: 'SELECT cabang_id FROM kiosk_shift_cutover LIMIT 0' },
		{ sql: 'SELECT cabang_id FROM kiosk_inventory_projection_permit LIMIT 0' }
	];
}

export function catalogTriggerPreconditions(
	definitions: { name: string; sql: string }[]
): D1Statement[] {
	return [
		'kiosk_inventory_produk_insert',
		'kiosk_inventory_produk_update',
		'kiosk_inventory_resep_produk_insert',
		'kiosk_inventory_resep_produk_update',
		'kiosk_inventory_resep_produk_delete'
	].map((name) => {
		const matches = definitions.filter((row) => row.name === name && typeof row.sql === 'string');
		if (matches.length !== 1) throw new Error(`Definisi trigger ${name} tidak lengkap`);
		return {
			sql: "SELECT CASE WHEN (SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?) IS ? THEN 0 ELSE abs(-9223372036854775808) END",
			params: [name, matches[0].sql]
		};
	});
}

export function reportIndexPreconditions(): D1Statement[] {
	return [
		{
			sql: 'SELECT cabang_id, preparation_completed_at, id, sumber, preparation_state, waktu FROM buku_kas LIMIT 0'
		}
	];
}

/** Apply one reviewed Drizzle migration SQL + d1_migrations ledger insert in ONE atomic D1 batch. */
export async function applySingleMigrationD1(
	client: D1RestClient,
	options: {
		migrationName: string;
		sqlText: string;
		expectedPrefix: string[];
		preconditions?: D1Statement[];
		postconditions?: D1Statement[];
	}
): Promise<{ status: 'applied' | 'already_applied'; statementCount: number }> {
	const currentRows = await client.query('SELECT name FROM d1_migrations ORDER BY id');
	const current = currentRows.map((row) => String(row.name));
	const expectedAfter = [...options.expectedPrefix, options.migrationName];
	if (
		current.length === expectedAfter.length &&
		current.every((name, idx) => name === expectedAfter[idx])
	) {
		return { status: 'already_applied', statementCount: 0 };
	}
	if (
		current.length !== options.expectedPrefix.length ||
		!current.every((name, idx) => name === options.expectedPrefix[idx])
	) {
		throw new Error(
			`Ledger d1_migrations tidak cocok: terakhir=${current.at(-1) ?? '-'} (diharapkan ${options.expectedPrefix.at(-1) ?? '-'})`
		);
	}
	const parts = options.sqlText
		.split('--> statement-breakpoint')
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
	if (!parts.length) throw new Error('SQL migrasi kosong');
	const statements: D1Statement[] = [
		...(options.preconditions ?? []),
		...parts.map((sql) => ({ sql })),
		...(options.postconditions ?? []),
		{ sql: 'INSERT INTO d1_migrations (name) VALUES (?)', params: [options.migrationName] }
	];
	await client.batch(statements);
	const afterRows = await client.query('SELECT name FROM d1_migrations ORDER BY id');
	const after = afterRows.map((row) => String(row.name));
	if (
		after.length !== expectedAfter.length ||
		!after.every((name, idx) => name === expectedAfter[idx])
	) {
		throw new Error('Verifikasi readback d1_migrations gagal');
	}
	const fkRows = await client.query('PRAGMA foreign_key_check');
	if (fkRows.length > 0) throw new Error('PRAGMA foreign_key_check menemukan pelanggaran');
	return { status: 'applied', statementCount: statements.length };
}
