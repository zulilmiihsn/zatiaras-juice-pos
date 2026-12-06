import { classifyLegacyHeaders, type LegacyHeader } from './legacyMigrationPreflight.ts';

type Row = Record<string, unknown>;
export interface LegacySnapshot {
	headers: Row[];
	details: Row[];
	sessions: Row[];
	products: Row[];
	orphanDetails: number;
}

function object(value: unknown): Row {
	if (!value || typeof value !== 'object' || Array.isArray(value))
		throw new Error('Snapshot tidak valid');
	return value as Row;
}
function rows(value: unknown): Row[] {
	if (!Array.isArray(value)) throw new Error('Snapshot tidak lengkap');
	return value.map(object);
}
function id(value: unknown): string {
	if (typeof value !== 'string' || !value.trim()) throw new Error('Identitas snapshot tidak valid');
	return value;
}
function integer(value: unknown, minimum: number): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum)
		throw new Error('Nominal atau jumlah snapshot tidak valid');
	return value;
}
function uniqueIndex(values: Row[]): Map<string, Row> {
	const map = new Map<string, Row>();
	for (const value of values) {
		const key = id(value.id);
		if (map.has(key)) throw new Error('ID snapshot duplikat');
		map.set(key, value);
	}
	return map;
}

/** Read the source in one PostgreSQL statement; never logs or writes the returned business data. */
export async function readLegacySnapshot(
	options: { project: string; token: string },
	fetcher: typeof fetch = fetch
): Promise<LegacySnapshot> {
	if (!/^[a-z0-9]{20}$/.test(options.project) || !options.token)
		throw new Error('Kredensial sumber tidak valid');
	const query = `WITH h AS (SELECT * FROM public.buku_kas WHERE waktu >= timestamptz '2026-11-14 00:00:00+08' AND waktu < timestamptz '2026-12-06 00:00:00+08'), d AS (SELECT t.* FROM public.transaksi_kasir t JOIN h ON t.buku_kas_id=h.id), s AS (SELECT s.* FROM public.sesi_toko s WHERE EXISTS (SELECT 1 FROM h WHERE h.id_sesi_toko=s.id)), p AS (SELECT p.* FROM public.produk p WHERE EXISTS (SELECT 1 FROM d WHERE d.produk_id=p.id)) SELECT jsonb_build_object('headers', COALESCE((SELECT jsonb_agg(to_jsonb(h) ORDER BY h.id) FROM h),'[]'::jsonb), 'details', COALESCE((SELECT jsonb_agg(to_jsonb(d) ORDER BY d.id) FROM d),'[]'::jsonb), 'sessions', COALESCE((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM s),'[]'::jsonb), 'products', COALESCE((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM p),'[]'::jsonb), 'header_count', (SELECT count(*) FROM h), 'detail_count', (SELECT count(*) FROM d), 'session_count', (SELECT count(*) FROM s), 'product_count', (SELECT count(*) FROM p), 'orphan_details', (SELECT count(*) FROM public.transaksi_kasir t WHERE t.created_at >= timestamptz '2026-11-14 00:00:00+08' AND t.created_at < timestamptz '2026-12-06 00:00:00+08' AND NOT EXISTS (SELECT 1 FROM public.buku_kas b WHERE b.id=t.buku_kas_id))) AS snapshot`;
	const response = await fetcher(
		`https://api.supabase.com/v1/projects/${options.project}/database/query`,
		{
			method: 'POST',
			headers: { Authorization: `Bearer ${options.token}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ query, read_only: true }),
			signal: AbortSignal.timeout(30000)
		}
	);
	if (!response.ok) throw new Error(`Snapshot sumber gagal (HTTP ${response.status})`);
	const result: unknown = await response.json();
	if (!Array.isArray(result) || result.length !== 1)
		throw new Error('Respons snapshot tidak lengkap');
	const snapshot = object(object(result[0]).snapshot);
	const headers = rows(snapshot.headers),
		details = rows(snapshot.details),
		sessions = rows(snapshot.sessions),
		products = rows(snapshot.products);
	if (
		integer(snapshot.header_count, 0) !== headers.length ||
		integer(snapshot.detail_count, 0) !== details.length ||
		integer(snapshot.session_count, 0) !== sessions.length ||
		integer(snapshot.product_count, 0) !== products.length
	)
		throw new Error('Snapshot tidak lengkap');
	const orphanDetails = integer(snapshot.orphan_details, 0);
	if (orphanDetails) throw new Error('Detail sumber tanpa header ditemukan');
	const h = uniqueIndex(headers),
		s = uniqueIndex(sessions),
		p = uniqueIndex(products);
	uniqueIndex(details);
	const normalized: LegacyHeader[] = headers.map((row) => ({
		id: id(row.id),
		transactionId: row.transaction_id === null ? null : id(row.transaction_id),
		amount: integer(row.amount, 0),
		time: id(row.waktu)
	}));
	if (classifyLegacyHeaders(normalized, [], { start: '2026-11-14', end: '2026-12-05' }).excluded)
		throw new Error('Header di luar periode');
	const sums = new Map<string, bigint>();
	for (const row of details) {
		const headerId = id(row.buku_kas_id),
			header = h.get(headerId);
		if (!header || row.transaction_id !== header.transaction_id)
			throw new Error('Relasi detail tidak valid');
		if (row.produk_id !== null && !p.has(id(row.produk_id)))
			throw new Error('Produk sumber tidak ditemukan');
		integer(row.qty, 1);
		sums.set(headerId, (sums.get(headerId) ?? 0n) + BigInt(integer(row.amount, 0)));
	}
	for (const row of headers) {
		if (row.id_sesi_toko !== null && !s.has(id(row.id_sesi_toko)))
			throw new Error('Sesi sumber tidak ditemukan');
		if (sums.get(id(row.id)) !== BigInt(integer(row.amount, 0)))
			throw new Error('Total detail tidak cocok dengan header');
	}
	return { headers, details, sessions, products, orphanDetails };
}
