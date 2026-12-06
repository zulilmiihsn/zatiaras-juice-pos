// This rehearsal owns a private SQLite database. It cannot write to a D1 binding.
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { normalizeMoney } from '../src/lib/utils/money.ts';
import type { LegacySnapshot } from '../src/lib/server/legacyMigrationSnapshot.ts';

type Row = Record<string, unknown>;
function text(v: unknown) {
	if (typeof v !== 'string' || !v.trim()) throw Error('Teks sumber tidak valid');
	return v;
}
function optional(v: unknown) {
	return v == null ? null : text(v);
}
function money(v: unknown) {
	if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0)
		throw Error('Nominal sumber tidak valid');
	return normalizeMoney(v);
}
function day(v: unknown) {
	const time = text(v);
	if (!/(Z|[+-]\d\d:\d\d)$/.test(time)) throw Error('Zona waktu wajib');
	return new Date(Date.parse(time) + 8 * 3600000).toISOString().slice(0, 10);
}

export function rehearseLegacySales(
	snapshot: LegacySnapshot,
	branch: 'berau' | 'samarinda',
	baseline: { daily: Row[]; products: Row[] } = { daily: [], products: [] },
	verifiedBackupSql?: string,
	includeImportPlan = false
) {
	const db = new DatabaseSync(':memory:');
	try {
		let applied = new Set<string>();
		if (verifiedBackupSql) {
			// Wrangler emits some FK target indexes after the data. Validate the entire restored graph before rehearsal.
			db.exec('PRAGMA foreign_keys=OFF');
			db.exec(verifiedBackupSql);
			db.exec('PRAGMA foreign_keys=ON');
			if (db.prepare('PRAGMA foreign_key_check').get()) throw Error('Backup tidak valid');
			applied = new Set(
				db
					.prepare('SELECT name FROM d1_migrations')
					.all()
					.map((r) => String(r.name))
			);
		}
		for (const file of readdirSync('drizzle')
			.filter((f) => f.endsWith('.sql') && !applied.has(f))
			.sort())
			db.exec(readFileSync(`drizzle/${file}`, 'utf8'));
		const products = new Map(snapshot.products.map((p) => [text(p.id), text(p.name)]));
		const sessions = new Map(snapshot.sessions.map((s) => [text(s.id), s]));
		const items = new Map<string, Row[]>();
		for (const t of snapshot.details) {
			const key = text(t.buku_kas_id);
			const group = items.get(key) ?? [];
			group.push(t);
			items.set(key, group);
		}
		const plan: string[] = [];
		let capture = false;
		const run = (sql: string, ...args: SQLInputValue[]) => {
			const stmt = db.prepare(sql);
			// SQLite expandedSQL cannot round-trip a TEXT parameter containing NUL.
			if (args.some((v) => typeof v === 'string' && v.includes('\0')))
				throw Error('Teks sumber mengandung NUL');
			stmt.run(...args);
			if (capture) plan.push(stmt.expandedSQL + ';');
		};
		// Copy only report facts for the selected branch. Never execute SQL from a backup.
		for (const [table, facts, columns] of [
			[
				'ringkasan_penjualan_harian',
				baseline.daily,
				[
					'id',
					'cabang_id',
					'tanggal_penjualan',
					'jumlah_transaksi',
					'jumlah_item',
					'penjualan_kotor',
					'penjualan_tunai',
					'penjualan_nontunai',
					'total_hpp'
				]
			],
			[
				'penjualan_produk_harian',
				baseline.products,
				[
					'id',
					'cabang_id',
					'tanggal_penjualan',
					'produk_id',
					'nama_produk',
					'jumlah',
					'jumlah_transaksi',
					'penjualan_kotor',
					'penjualan_tunai',
					'penjualan_nontunai'
				]
			]
		] as const) {
			for (const fact of facts) {
				if (fact.cabang_id !== branch) throw Error('Cabang ringkasan berbeda');
				const values = columns.map((col) => {
					const v = fact[col];
					if (typeof v !== 'number' && typeof v !== 'string')
						throw Error('Ringkasan tidak lengkap');
					return v;
				});
				run(
					`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
					...values
				);
			}
		}
		const initialHeaders = Number(db.prepare('SELECT COUNT(*) n FROM buku_kas').get()?.n);
		const initialDetails = Number(db.prepare('SELECT COUNT(*) n FROM transaksi_kasir').get()?.n);
		function apply() {
			let inserted = 0;
			db.exec('BEGIN IMMEDIATE');
			try {
				for (const h of snapshot.headers) {
					const id = text(h.id),
						tx = text(h.transaction_id),
						date = day(h.waktu),
						amount = money(h.amount),
						payment = text(h.payment_method);
					if (
						date < '2026-11-14' ||
						date > '2026-12-05' ||
						h.sumber !== 'pos' ||
						h.tipe !== 'in' ||
						h.jenis !== 'pendapatan_usaha' ||
						!['tunai', 'non-tunai'].includes(payment)
					)
						throw Error('Transaksi di luar kontrak impor');
					const lines = items.get(id);
					if (
						!lines?.length ||
						lines.reduce((n, t) => n + BigInt(money(t.amount)), 0n) !== BigInt(amount)
					)
						throw Error('Subtotal berbeda');
					// Only skip a marker produced by this same immutable snapshot inside this private rehearsal.
					if (
						db
							.prepare(
								'SELECT 1 FROM pos_impor_supabase WHERE cabang_id=? AND buku_kas_id=? AND transaction_id=?'
							)
							.get(branch, id, tx)
					)
						continue;
					// Fail closed even if a sale with the same transaction_id but a different PK arrived after backup.
					run(
						`INSERT INTO pos_impor_supabase(cabang_id,buku_kas_id,transaction_id) SELECT ?,?,CASE WHEN EXISTS(SELECT 1 FROM buku_kas WHERE cabang_id=? AND transaction_id=?) THEN NULL ELSE ? END`,
						branch,
						id,
						branch,
						tx,
						tx
					);
					const sid = optional(h.id_sesi_toko);
					if (sid) {
						const s = sessions.get(sid);
						if (!s) throw Error('Sesi hilang');
						run(
							'INSERT INTO sesi_toko(id,cabang_id,kas_awal,waktu_buka,waktu_tutup,is_active) VALUES(?,?,?,?,?,0) ON CONFLICT(id) DO UPDATE SET kas_awal=NULL WHERE cabang_id<>excluded.cabang_id OR kas_awal<>excluded.kas_awal OR waktu_buka<>excluded.waktu_buka OR waktu_tutup IS NOT excluded.waktu_tutup OR is_active IS NOT 0',
							sid,
							branch,
							money(s.opening_cash),
							text(s.opening_time),
							optional(s.closing_time)
						);
					}
					run(
						`INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal,jumlah,deskripsi,nama_pelanggan,metode_bayar,transaction_id,id_sesi_toko,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
						id,
						branch,
						text(h.waktu),
						'pos',
						'in',
						'pendapatan_usaha',
						amount,
						h.qty == null ? null : money(h.qty),
						optional(h.description),
						optional(h.customer_name),
						payment,
						tx,
						sid,
						text(h.created_at)
					);
					let qty = 0;
					const productKeys = new Set<string>();
					for (const t of lines) {
						const pid = optional(t.produk_id),
							custom = optional(t.custom_name),
							name = custom ?? (pid ? products.get(pid) : null),
							n = money(t.qty),
							gross = money(t.amount);
						if (!name || !n || t.transaction_id !== tx || day(t.created_at) !== date)
							throw Error('Detail tidak dapat direkonsiliasi');
						const key = pid ?? `custom:${name}`;
						run(
							`INSERT INTO transaksi_kasir(id,cabang_id,buku_kas_id,produk_id,nama_kustom,jumlah,nominal,harga,nama_produk,transaction_id,created_at,nominal_hpp) VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)`,
							text(t.id),
							branch,
							id,
							pid,
							custom,
							n,
							gross,
							t.price == null ? null : money(t.price),
							name,
							tx,
							text(t.created_at)
						);
						run(
							`INSERT INTO penjualan_produk_harian(id,cabang_id,tanggal_penjualan,produk_id,nama_produk,jumlah,penjualan_kotor,penjualan_tunai,penjualan_nontunai,jumlah_transaksi) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(cabang_id,tanggal_penjualan,produk_id) DO UPDATE SET jumlah=jumlah+excluded.jumlah,penjualan_kotor=penjualan_kotor+excluded.penjualan_kotor,penjualan_tunai=penjualan_tunai+excluded.penjualan_tunai,penjualan_nontunai=penjualan_nontunai+excluded.penjualan_nontunai,jumlah_transaksi=jumlah_transaksi+excluded.jumlah_transaksi`,
							`${branch}:${date}:${key}`,
							branch,
							date,
							key,
							name,
							n,
							gross,
							payment === 'tunai' ? gross : 0,
							payment === 'tunai' ? 0 : gross,
							productKeys.has(key) ? 0 : 1
						);
						productKeys.add(key);
						qty += n;
					}
					run(
						`INSERT INTO ringkasan_penjualan_harian(id,cabang_id,tanggal_penjualan,jumlah_transaksi,jumlah_item,penjualan_kotor,penjualan_tunai,penjualan_nontunai) VALUES(?,?,?,1,?,?,?,?) ON CONFLICT(cabang_id,tanggal_penjualan) DO UPDATE SET jumlah_transaksi=jumlah_transaksi+1,jumlah_item=jumlah_item+excluded.jumlah_item,penjualan_kotor=penjualan_kotor+excluded.penjualan_kotor,penjualan_tunai=penjualan_tunai+excluded.penjualan_tunai,penjualan_nontunai=penjualan_nontunai+excluded.penjualan_nontunai`,
						`${branch}:${date}`,
						branch,
						date,
						qty,
						amount,
						payment === 'tunai' ? amount : 0,
						payment === 'tunai' ? 0 : amount
					);
					inserted++;
				}
				if (
					Number(db.prepare('SELECT count(*) n FROM transaksi_kasir').get()?.n) !==
						initialDetails + snapshot.details.length ||
					Number(db.prepare('SELECT count(*) n FROM buku_kas').get()?.n) !==
						initialHeaders + snapshot.headers.length
				)
					throw Error('Jumlah hasil berbeda');
				db.exec('COMMIT');
				return inserted;
			} catch (error) {
				db.exec('ROLLBACK');
				throw error;
			}
		}
		capture = includeImportPlan;
		const inserted = apply();
		capture = false;
		const retryInserted = apply();
		const daily = db
			.prepare(
				'SELECT tanggal_penjualan, jumlah_transaksi, jumlah_item, penjualan_kotor, penjualan_tunai, penjualan_nontunai FROM ringkasan_penjualan_harian ORDER BY tanggal_penjualan'
			)
			.all();
		if (
			db.prepare('PRAGMA foreign_key_check').get() ||
			db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok'
		)
			throw Error('Integritas hasil simulasi gagal');
		return {
			inserted,
			importPlan: includeImportPlan ? plan : undefined,
			retryInserted,
			initialHeaders,
			initialDetails,
			details: snapshot.details.length,
			daily
		};
	} finally {
		db.close();
	}
}
