import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { UAT_PRODUCT_ID } from './config.mjs';

export function fakeHeaders(cookies = []) {
	return {
		getSetCookie: () => cookies,
		get: () => (cookies.length ? cookies.join(', ') : null)
	};
}

export function fakeResponse(status, body, cookies = []) {
	return {
		ok: status >= 200 && status < 300,
		status,
		headers: fakeHeaders(cookies),
		async json() {
			return body;
		}
	};
}

export function createFakeSocket() {
	const listeners = new Map();
	return {
		addEventListener(type, callback) {
			const set = listeners.get(type) ?? new Set();
			set.add(callback);
			listeners.set(type, set);
		},
		removeEventListener(type, callback) {
			listeners.get(type)?.delete(callback);
		},
		emit(message) {
			for (const callback of listeners.get('message') ?? []) {
				callback({ data: JSON.stringify(message) });
			}
		},
		close() {}
	};
}

export async function selfTestTemp() {
	const { mkdtemp, rm } = await import('node:fs/promises');
	const { tmpdir } = await import('node:os');
	const root = await mkdtemp(join(tmpdir(), 'zatiaras-uat-safety-'));
	const repo = join(root, 'workspace', 'repo');
	const external = join(root, 'external');
	await mkdir(repo, { recursive: true });
	await mkdir(external, { recursive: true });
	return {
		root,
		repo,
		workspace: join(root, 'workspace'),
		external,
		async cleanup() {
			await rm(root, { recursive: true, force: true });
		}
	};
}

export function selfTestConfig() {
	return JSON.stringify({
		d1_databases: [
			{
				binding: 'DB_SAMARINDA_GROUP',
				database_name: 'db-samarinda',
				database_id: '10000000-0000-4000-8000-000000000001'
			},
			{
				binding: 'DB_BALIKPAPAN_GROUP',
				database_name: 'db-balikpapan',
				database_id: '20000000-0000-4000-8000-000000000002'
			},
			{
				binding: 'DB_BERAU_GROUP',
				database_name: 'db-berau',
				database_id: '30000000-0000-4000-8000-000000000003'
			}
		]
	});
}

export function fakeD1Runner({ rowsSequence = [], mismatch = false, capture = [] } = {}) {
	let lookupIndex = 0;
	return async (args, options) => {
		capture.push({ args, options });
		const operation = args[4];
		if (operation === 'info') {
			return {
				status: 0,
				stderr: '',
				stdout: JSON.stringify({
					name: mismatch ? 'wrong' : 'db-samarinda',
					uuid: '10000000-0000-4000-8000-000000000001',
					version: 'production'
				})
			};
		}
		const result = rowsSequence[Math.min(lookupIndex, rowsSequence.length - 1)] ?? [];
		lookupIndex += 1;
		return { status: 0, stderr: '', stdout: JSON.stringify([{ results: result }]) };
	};
}

export function makeFakeFetch({
	activeSessions = [{ id: 'session-1' }],
	checkoutMode = 'success',
	deleteStatus = 200,
	transactionResidue = [],
	ledgerResidue = [],
	onCheckout,
	onRequest
} = {}) {
	return async (url, init = {}) => {
		const parsed = new URL(url);
		const method = String(init.method ?? 'GET').toUpperCase();
		onRequest?.({ url: parsed, method, init });
		if (parsed.pathname === '/api/csrf') {
			return fakeResponse(200, { token: 'csrf-safe-test' }, ['zatiaras_csrf=c']);
		}
		if (parsed.pathname === '/api/veriflogin') {
			const username = JSON.parse(init.body).username;
			return fakeResponse(
				200,
				{ success: true, user: { username, role: username === 'kasir' ? 'kasir' : 'pemilik' } },
				[`zatiaras_sid=${username}`]
			);
		}
		if (parsed.pathname === '/api/logout') return fakeResponse(200, { success: true });
		if (parsed.pathname === '/api/sesi-toko') return fakeResponse(200, activeSessions);
		if (parsed.pathname === '/api/produk') return fakeResponse(200, [{ id: UAT_PRODUCT_ID }]);
		if (parsed.pathname === '/api/pos/quote')
			return fakeResponse(200, { quote_token: 'quote-safe' });
		if (parsed.pathname === '/api/pos/transaction') {
			onCheckout?.();
			if (checkoutMode === 'network') throw new Error('network ambiguous');
			if (checkoutMode === 'server') return fakeResponse(503, null);
			return fakeResponse(200, {
				ok: true,
				data: { transaction_id: 'tx-1', buku_kas_id: 'ledger-1' }
			});
		}
		if (parsed.pathname === '/api/transaksi-kasir' && method === 'DELETE') {
			return fakeResponse(
				deleteStatus,
				deleteStatus === 404 ? { error: 'not found' } : { ok: true }
			);
		}
		if (parsed.pathname === '/api/transaksi-kasir') return fakeResponse(200, transactionResidue);
		if (parsed.pathname === '/api/buku-kas') return fakeResponse(200, ledgerResidue);
		throw new Error(`Unexpected fake request: ${method} ${parsed.pathname}`);
	};
}
