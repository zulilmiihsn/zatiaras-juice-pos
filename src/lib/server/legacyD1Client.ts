export type SqlParam = string | number | null;
export interface D1Statement {
	sql: string;
	params?: SqlParam[];
}
export interface D1ResultSet {
	results: Record<string, unknown>[];
	success: boolean;
}
export interface D1RestClient {
	query: (sql: string, params?: SqlParam[]) => Promise<Record<string, unknown>[]>;
	batch: (statements: D1Statement[]) => Promise<D1ResultSet[]>;
}

export type Row = Record<string, unknown>;

function sanitizeErrorText(text: string, secret: string): string {
	return secret ? text.split(secret).join('[REDACTED]') : text;
}

/** Create a D1 REST API client using Cloudflare's atomic `{ batch: [...] }` endpoint. */
export function createD1RestClient(options: {
	accountId: string;
	databaseId: string;
	token: string;
	fetcher?: typeof fetch;
	timeoutMs?: number;
}): D1RestClient {
	if (
		!/^[a-f0-9]{32}$/.test(options.accountId) ||
		!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(options.databaseId) ||
		!options.token
	) {
		throw new Error('Konfigurasi koneksi D1 tidak valid');
	}
	const fetcher = options.fetcher ?? fetch;
	const timeoutMs = options.timeoutMs ?? 28_000;
	const endpoint = `https://api.cloudflare.com/client/v4/accounts/${options.accountId}/d1/database/${options.databaseId}/query`;

	async function post(payload: unknown, expectedResults: number): Promise<D1ResultSet[]> {
		let response: Response;
		try {
			response = await fetcher(endpoint, {
				method: 'POST',
				headers: {
					authorization: `Bearer ${options.token}`,
					'content-type': 'application/json'
				},
				body: JSON.stringify(payload),
				redirect: 'error',
				signal: AbortSignal.timeout(timeoutMs)
			});
		} catch (error) {
			const msg = sanitizeErrorText(
				error instanceof Error ? error.message : String(error),
				options.token
			);
			// eslint-disable-next-line preserve-caught-error -- Sengaja tidak menempelkan cause mentah agar nilai token tidak bocor.
			throw new Error(`Permintaan D1 gagal (jaringan/timeout): ${msg}`);
		}
		let body: unknown;
		try {
			body = await response.json();
		} catch {
			throw new Error(`Respons D1 bukan JSON valid (HTTP ${response.status})`);
		}
		const record = body && typeof body === 'object' && !Array.isArray(body) ? (body as Row) : null;
		if (!response.ok || record?.success !== true || !Array.isArray(record.result)) {
			const codes = Array.isArray(record?.errors)
				? record.errors
						.map((e) => (e && typeof e === 'object' ? (e as Row).code : undefined))
						.filter((c) => Number.isSafeInteger(c))
						.join(',')
				: '';
			throw new Error(
				`Eksekusi D1 ditolak (HTTP ${response.status}${codes ? `; kode ${codes}` : ''})`
			);
		}
		if (record.result.length !== expectedResults) {
			throw new Error(
				`Jumlah hasil D1 tidak cocok (${record.result.length} vs ${expectedResults})`
			);
		}
		const sets: D1ResultSet[] = [];
		for (const item of record.result) {
			if (!item || typeof item !== 'object' || Array.isArray(item)) {
				throw new Error('Entri hasil D1 tidak valid');
			}
			const entry = item as Row;
			if (entry.success !== true || !Array.isArray(entry.results)) {
				throw new Error('Pernyataan dalam batch D1 gagal');
			}
			sets.push({ results: entry.results as Row[], success: true });
		}
		return sets;
	}

	return {
		async query(sql: string, params?: SqlParam[]) {
			const [first] = await post(params?.length ? { sql, params } : { sql }, 1);
			return first.results;
		},
		async batch(statements: D1Statement[]) {
			if (!statements.length) throw new Error('Batch D1 tidak boleh kosong');
			const payload = {
				batch: statements.map((stmt) =>
					stmt.params?.length ? { sql: stmt.sql, params: stmt.params } : { sql: stmt.sql }
				)
			};
			return post(payload, statements.length);
		}
	};
}
