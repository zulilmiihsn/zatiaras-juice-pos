import assert from 'node:assert/strict';
import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { runArchive } from '../../lib/server/archive/archiveUseCase';
import type { BranchContext } from '../../lib/server/branchResolver';

export interface ArchiveChunkHarness {
	objects: Map<string, string>;
	storage: {
		put(key: string, value: string): Promise<void>;
		get(
			key: string
		): Promise<{ text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer> } | null>;
	};
	seedHeaders(
		count: number,
		opts?: { prefix?: string; padSnapshot?: number; day?: string }
	): Promise<string[]>;
	ledgerTotal(): Promise<number>;
	resetAll(): Promise<void>;
	observePayloadReads(onBeforeBatch?: () => Promise<void>): {
		db: D1Database;
		transferredRows: () => number;
	};
}

export function createArchiveChunkHarness(db: D1Database): ArchiveChunkHarness {
	const objects = new Map<string, string>();
	const storage = {
		async put(key: string, value: string) {
			objects.set(key, value);
		},
		async get(key: string) {
			if (!objects.has(key)) return null;
			const text = objects.get(key)!;
			return {
				text: async () => text,
				arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer
			};
		}
	};

	async function seedHeaders(
		count: number,
		opts: { prefix?: string; padSnapshot?: number; day?: string } = {}
	): Promise<string[]> {
		const ids: string[] = [];
		const day = opts.day ?? '2024-06-15';
		const pad = opts.padSnapshot ?? 0;
		const stmts = [];
		for (let i = 0; i < count; i++) {
			const id = `${opts.prefix ?? 'ck'}-${i}`;
			ids.push(id);
			stmts.push(
				db
					.prepare(
						`INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal,metode_bayar,receipt_snapshot,transaction_id,idempotency_key)
					 VALUES(?, 'samarinda', '${day}T02:00:00.000Z', 'catat', 'in', 'pendapatan_usaha', 1000, 'tunai', ?, ?, ?)`
					)
					.bind(id, 'x'.repeat(pad), `tx-${id}`, `key-${id}`)
			);
			stmts.push(
				db
					.prepare(
						`INSERT INTO transaksi_kasir(id,cabang_id,buku_kas_id,jumlah,nominal,transaction_id,created_at)
					 VALUES(?, 'samarinda', ?, 1, 1000, ?, '${day}T02:00:00.000Z')`
					)
					.bind(`tk-${id}`, id, `tx-${id}`)
			);
		}
		for (let i = 0; i < stmts.length; i += 50) {
			await db.batch(stmts.slice(i, i + 50));
		}
		return ids;
	}

	async function ledgerTotal(): Promise<number> {
		const active = await db
			.prepare(`SELECT COALESCE(SUM(nominal),0) AS n FROM buku_kas WHERE cabang_id='samarinda'`)
			.first<number>('n');
		const archived = await db
			.prepare(
				`SELECT COALESCE(SUM(total_nominal),0) AS n FROM ringkasan_kas_arsip_harian WHERE cabang_id='samarinda'`
			)
			.first<number>('n');
		return Number(active || 0) + Number(archived || 0);
	}

	async function resetAll() {
		objects.clear();
		await db.batch(
			[
				'transaksi_kasir',
				'buku_kas',
				'archive_job_items',
				'archive_jobs',
				'ringkasan_kas_arsip_harian',
				'pengaturan'
			].map((t) => db.prepare(`DELETE FROM ${t}`))
		);
	}

	// Observe actual rows returned by the real adapter, not SQL text or a mocked size detector.
	function observePayloadReads(onBeforeBatch?: () => Promise<void>) {
		let transferredRows = 0;
		const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
		const observe = (result: { results?: Record<string, unknown>[] }) => {
			transferredRows += (result.results || []).filter(
				(row) => 'receipt_snapshot' in row || 'catatan' in row
			).length;
		};
		function wrap(statement: D1PreparedStatement): D1PreparedStatement {
			const proxy = new Proxy(statement, {
				get(target, key) {
					if (key === 'bind') return (...values: unknown[]) => wrap(target.bind(...values));
					if (key === 'all')
						return async () => {
							const result = await target.all<Record<string, unknown>>();
							observe(result);
							return result;
						};
					const value = Reflect.get(target, key);
					return typeof value === 'function' ? value.bind(target) : value;
				}
			});
			originals.set(proxy, statement);
			return proxy;
		}
		const observed = new Proxy(db, {
			get(target, key) {
				if (key === 'prepare') return (query: string) => wrap(target.prepare(query));
				if (key === 'batch')
					return async (statements: D1PreparedStatement[]) => {
						await onBeforeBatch?.();
						const results = await target.batch<Record<string, unknown>>(
							statements.map((statement) => originals.get(statement) || statement)
						);
						for (const result of results) observe(result);
						return results;
					};
				const value = Reflect.get(target, key);
				return typeof value === 'function' ? value.bind(target) : value;
			}
		}) as D1Database;
		return { db: observed, transferredRows: () => transferredRows };
	}

	return { objects, storage, seedHeaders, ledgerTotal, resetAll, observePayloadReads };
}

// Payload chunk wajib dimulai dari baris terpilih (json_each/selected)
// lalu lookup per rowid. Rencana yang memindai semua baris cabang per chunk
// membuat arsip setahun O(n^2) (44 s per panggilan pada 15.000 transaksi).
export async function assertArchiveChunkQueryPlan(
	db: D1Database,
	harness: ArchiveChunkHarness,
	branch: BranchContext
): Promise<void> {
	await harness.resetAll();
	await harness.seedHeaders(120, { prefix: 'plan' });
	const captured: Array<{ sql: string; binds: unknown[] }> = [];
	function capture(statement: D1PreparedStatement, sql: string): D1PreparedStatement {
		return new Proxy(statement, {
			get(target, key) {
				if (key === 'bind')
					return (...values: unknown[]) => {
						if (sql.trimStart().startsWith('WITH selected AS MATERIALIZED'))
							captured.push({ sql, binds: values });
						return capture(target.bind(...values), sql);
					};
				const value = Reflect.get(target, key);
				return typeof value === 'function' ? value.bind(target) : value;
			}
		});
	}
	const planned = new Proxy(db, {
		get(target, key) {
			if (key === 'prepare') return (query: string) => capture(target.prepare(query), query);
			const value = Reflect.get(target, key);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	}) as D1Database;
	await runArchive(planned, harness.storage, branch, 2025, { chunkHeaders: 50, maxChunks: 1 });
	assert.equal(captured.length, 2, 'Satu query header + satu query detail per chunk');
	for (const { sql, binds } of captured) {
		const plan = (
			await db
				.prepare(`EXPLAIN QUERY PLAN ${sql}`)
				.bind(...binds)
				.all<{ detail: string }>()
		).results.map((row) => row.detail);
		const firstAccess = plan.find((line) => !line.startsWith('MATERIALIZE'));
		assert.match(firstAccess ?? '', /^SCAN chosen/, plan.join(' | '));
		assert.ok(
			!plan.some((line) => /\(cabang_id=\?\)$|^SCAN (?:bk|tk)\b|BLOOM FILTER/.test(line)),
			`Rencana memindai seluruh cabang: ${plan.join(' | ')}`
		);
	}
}
