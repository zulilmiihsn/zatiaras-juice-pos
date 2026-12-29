import { NOW } from './auth-fixture.mjs';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { ledgerCsrfTests } from './ledger-csrf.mjs';
import { ledgerRejectionTests, ledgerRecoveryTests } from './ledger-validation.mjs';
import { ledgerAuthorityTests } from './ledger-authority.mjs';

export async function compiledLedgerHttpTests({
	wireResponse,
	WorkerRequest,
	databases,
	branches
}) {
	const actors = {};
	async function repair(branch) {
		const db = databases[branches[branch]],
			actor = actors[branch];
		await db.prepare('DELETE FROM profil WHERE id=?').bind(actor.id).run();
		await db
			.prepare(
				"INSERT INTO profil(id,cabang_id,username,password,role)VALUES(?,?,?,'unusable-fixture-hash','pemilik')"
			)
			.bind(actor.id, branch, actor.id)
			.run();
		await db
			.prepare(
				'INSERT OR REPLACE INTO auth_sessions(id,cabang_id,user_id,username,role,created_at,expires_at,unlocked_pages,unlock_expires_at)VALUES(?,?,?,?,?,?,?,?,?)'
			)
			.bind(
				actor.sid,
				branch,
				actor.id,
				'stale-name',
				'kasir',
				NOW,
				Number.MAX_SAFE_INTEGER,
				'[]',
				0
			)
			.run();
	}
	for (const branch of Object.keys(branches)) {
		actors[branch] = { id: `owned-ledger-${branch}`, sid: `${branch}.${randomUUID()}` };
		await repair(branch);
	}
	const row = (id, extra = {}) => ({
		id,
		tipe: 'in',
		jenis: 'pendapatan_usaha',
		sumber: 'catat',
		nominal: '100000.123456',
		waktu: '2026-07-01T12:00:00.000Z',
		deskripsi: 'Owned compiled ledger fixture',
		metode_bayar: 'qris',
		...extra
	});
	async function request(branch, method, path, body, options = {}) {
		const sid = options.anonymous ? undefined : actors[branch].sid;
		let cookie = sid ? `zatiaras_sid=${sid}` : '';
		const headers = { Accept: 'application/json', ...(cookie ? { Cookie: cookie } : {}) };
		if (method !== 'GET') {
			const csrf = await wireResponse(
				'pages',
				new WorkerRequest('https://compiled.invalid/api/csrf', { headers })
			);
			assert.equal(csrf.status, 200, 'Native CSRF endpoint must issue the token');
			const token = JSON.parse(csrf.body).token;
			const cookies = csrf.headers['set-cookie'] || [];
			const issued = cookies.find((value) => value.startsWith('zatiaras_csrf='))?.split(';')[0];
			assert.ok(
				typeof token === 'string' && /^[a-f0-9]{64}$/.test(token),
				'Expected server-issued CSRF token, not a synthetic bypass'
			);
			assert.ok(
				issued === `zatiaras_csrf=${token}`,
				'Server response cookie must match its token; never print cookie values'
			);
			cookie = [cookie, issued].filter(Boolean).join('; ');
			headers.Cookie = cookie;
			headers['X-CSRF-Token'] = options.badCsrf ? 'owned-invalid-token' : token;
			headers['Content-Type'] = 'application/json';
		}
		return wireResponse(
			'pages',
			new WorkerRequest(`https://compiled.invalid${path}`, {
				method,
				headers,
				...(body === undefined ? {} : { body: JSON.stringify(body) })
			}),
			options.discardBody
		);
	}
	async function snapshot() {
		const result = {};
		for (const [binding, db] of Object.entries(databases)) {
			result[binding] = {};
			for (const table of [
				'buku_kas',
				'bahan',
				'bahan_mutasi',
				'produk',
				'produk_mutasi',
				'transaksi_kasir',
				'ringkasan_penjualan_harian',
				'penjualan_produk_harian',
				'ringkasan_kas_arsip_harian',
				'audit_logs',
				'audit_log_outbox'
			]) {
				const rows = (await db.prepare(`SELECT * FROM ${table}`).all()).results;
				result[binding][table] = rows.map((value) => JSON.stringify(value)).sort();
			}
		}
		return result;
	}
	async function stored(branch, id) {
		return databases[branches[branch]]
			.prepare(
				'SELECT nominal,metode_bayar,revision,cabang_id FROM buku_kas WHERE cabang_id=? AND id=?'
			)
			.bind(branch, id)
			.first();
	}
	await ledgerCsrfTests({
		actors,
		wireResponse,
		WorkerRequest,
		row,
		stored,
		snapshot,
		databases,
		branches,
		request
	});
	await ledgerRejectionTests({ row, snapshot, request, databases, actors, repair });
	await ledgerAuthorityTests({ databases, actors, snapshot, request, row, repair });
	await ledgerRecoveryTests({ databases, snapshot, request, row, stored });
}
