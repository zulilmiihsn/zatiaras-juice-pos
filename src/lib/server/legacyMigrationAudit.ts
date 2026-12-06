import { classifyLegacyHeaders, type LegacyHeader } from './legacyMigrationPreflight.ts';

interface AuditOptions {
	branch: 'samarinda' | 'berau';
	project: string;
	account: string;
	database: string;
	supabaseToken: string;
	cloudflareToken: string;
}

type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue {
	if (!value || typeof value !== 'object' || Array.isArray(value))
		throw new Error('Respons API tidak valid');
	return value as RecordValue;
}
function string(value: unknown): string {
	if (typeof value !== 'string' || !value) throw new Error('Field header tidak valid');
	return value;
}
function money(value: unknown): number {
	const raw = String(value);
	if (!/^\d+(?:\.0+)?$/.test(raw)) throw new Error('Nominal bukan rupiah bulat yang valid');
	const n = Number(raw);
	if (!Number.isSafeInteger(n) || n < 0) throw new Error('Nominal di luar rentang aman');
	return n;
}
function asHeader(value: unknown, source: boolean): LegacyHeader {
	const r = record(value);
	return {
		id: string(r.id),
		transactionId: r.transaction_id === null ? null : string(r.transaction_id),
		amount: money(source ? r.amount : r.nominal),
		time: string(r.waktu)
	};
}
function literal(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

/** Read-only, header-only audit. It does not authorize or prepare an import. */
export async function auditLegacyHeaders(
	opts: AuditOptions,
	fetcher: typeof fetch = fetch
): Promise<{ matched: number; unmatched: number; conflicts: number; excluded: number }> {
	if (
		!['samarinda', 'berau'].includes(opts.branch) ||
		!/^[a-z0-9]{20}$/.test(opts.project) ||
		!/^[a-f0-9]{32}$/.test(opts.account) ||
		!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(opts.database) ||
		!opts.supabaseToken ||
		!opts.cloudflareToken
	)
		throw new Error('Identitas atau kredensial audit tidak valid');
	const query = `SELECT id::text, transaction_id, amount::text, to_char(waktu AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS waktu, count(*) OVER() AS total_rows FROM public.buku_kas WHERE waktu >= timestamptz '2026-11-14 00:00:00+08' AND waktu < timestamptz '2026-12-06 00:00:00+08' ORDER BY id`;
	const sourceResponse = await fetcher(
		`https://api.supabase.com/v1/projects/${opts.project}/database/query`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${opts.supabaseToken}`,
				'Content-Type': 'application/json'
			},
			body: JSON.stringify({ query, read_only: true }),
			signal: AbortSignal.timeout(15000)
		}
	);
	if (!sourceResponse.ok)
		throw new Error(`Pembacaan Supabase gagal (HTTP ${sourceResponse.status})`);
	const data: unknown = await sourceResponse.json();
	if (!Array.isArray(data)) throw new Error('Respons Supabase tidak valid');
	if (data.length && Number(record(data[0]).total_rows) !== data.length)
		throw new Error('Respons sumber tidak lengkap');
	const source = data.map((row) => asHeader(row, true));
	const targets = new Map<string, LegacyHeader>();
	for (let offset = 0; offset < source.length; offset += 50) {
		const chunk = source.slice(offset, offset + 50);
		const ids = chunk.map((r) => literal(r.id)).join(',');
		const tx = chunk.flatMap((r) => (r.transactionId ? [literal(r.transactionId)] : []));
		const sql = `SELECT id, transaction_id, nominal, waktu, COUNT(*) OVER() AS total_rows FROM buku_kas WHERE cabang_id = ${literal(opts.branch)} AND (id IN (${ids})${tx.length ? ` OR transaction_id IN (${tx.join(',')})` : ''}) LIMIT 1001`;
		const response = await fetcher(
			`https://api.cloudflare.com/client/v4/accounts/${opts.account}/d1/database/${opts.database}/query`,
			{
				method: 'POST',
				headers: {
					Authorization: `Bearer ${opts.cloudflareToken}`,
					'Content-Type': 'application/json'
				},
				body: JSON.stringify({ sql }),
				signal: AbortSignal.timeout(15000)
			}
		);
		if (!response.ok) throw new Error(`Pembacaan D1 gagal (HTTP ${response.status})`);
		const result = record(await response.json());
		if (result.success !== true || !Array.isArray(result.result) || result.result.length !== 1)
			throw new Error('Respons D1 tidak valid');
		const rows = record(result.result[0]).results;
		if (
			!Array.isArray(rows) ||
			rows.length > 1000 ||
			(rows.length > 0 && Number(record(rows[0]).total_rows) !== rows.length)
		)
			throw new Error('Respons D1 tidak lengkap');
		for (const row of rows) {
			const parsed = asHeader(row, false);
			const previous = targets.get(parsed.id);
			if (previous && JSON.stringify(previous) !== JSON.stringify(parsed))
				throw new Error('Target berubah selama audit');
			targets.set(parsed.id, parsed);
		}
	}
	return classifyLegacyHeaders(source, [...targets.values()], {
		start: '2026-11-14',
		end: '2026-12-05'
	});
}
