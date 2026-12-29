import { lookupByIdempotency, createUatRtkRunner } from './d1-lookup.mjs';
import { atomicWriteJournal, readJournal } from './journal.mjs';
import { requestJson, rows, login, logout } from './http.mjs';
import { openRawSocket, RealtimeCollector, exactRealtimePredicate } from './realtime.mjs';
import {
	REPO_ROOT,
	WORKSPACE_ROOT,
	loadAllowlistedEnv,
	canonicalizeExternalPath,
	validateD1Config,
	CONFIG_FILE
} from '../d1-backup.mjs';
import { randomBytes } from 'node:crypto';
import {
	validateOptions,
	UAT_ENV_KEYS,
	requireSecrets,
	buildMinimalChildEnv,
	BRANCH_BINDINGS,
	HumanNeededError,
	UAT_PRODUCT_ID,
	IDEMPOTENCY_PATTERN
} from './config.mjs';
import { mkdir, chmod, stat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export async function cleanupJournal({
	journalPath,
	journal,
	owner,
	fetchImpl,
	baseUrl,
	config,
	runner,
	childEnv,
	secrets,
	repoRoot
}) {
	let current = journal;
	if (!current.transaction_id) {
		const lookup = await lookupByIdempotency({
			journal: current,
			config,
			runner,
			childEnv,
			secrets,
			repoRoot
		});
		if (lookup) {
			current = {
				...current,
				transaction_id: lookup.transaction_id,
				buku_kas_id: lookup.id,
				status: 'recovered'
			};
			await atomicWriteJournal(journalPath, current);
		}
	}
	let deleteStatus = null;
	if (current.transaction_id) {
		const deletion = await requestJson(
			fetchImpl,
			baseUrl,
			`/api/transaksi-kasir?transaction_id=${encodeURIComponent(current.transaction_id)}`,
			{ method: 'DELETE', auth: owner }
		);
		deleteStatus = deletion.status;
		if (!deletion.ok && deletion.status !== 404) {
			throw new Error(`Cleanup DELETE gagal: HTTP ${deletion.status}`);
		}
	}
	let transactionRows = [];
	let ledgerRows = [];
	if (current.transaction_id) {
		const [transactionCheck, ledgerCheck] = await Promise.all([
			requestJson(
				fetchImpl,
				baseUrl,
				`/api/transaksi-kasir?branch=${encodeURIComponent(current.branch)}&transaction_id=${encodeURIComponent(current.transaction_id)}&limit=2`,
				{ auth: owner }
			),
			requestJson(
				fetchImpl,
				baseUrl,
				`/api/buku-kas?branch=${encodeURIComponent(current.branch)}&transaction_id=${encodeURIComponent(current.transaction_id)}&limit=2`,
				{ auth: owner }
			)
		]);
		if (!transactionCheck.ok || !ledgerCheck.ok) {
			throw new Error('Cleanup verification API tidak definitif');
		}
		transactionRows = rows(transactionCheck.body);
		ledgerRows = rows(ledgerCheck.body);
	}
	const idempotencyResidue = await lookupByIdempotency({
		journal: current,
		config,
		runner,
		childEnv,
		secrets,
		repoRoot
	});
	if (transactionRows.length !== 0 || ledgerRows.length !== 0 || idempotencyResidue) {
		throw new Error('Cleanup gagal: residue production masih ada');
	}
	if (deleteStatus === 404 && (transactionRows.length || ledgerRows.length || idempotencyResidue)) {
		throw new Error('DELETE 404 tidak dapat diterima karena residue belum nol');
	}
	const cleaned = {
		...current,
		status: 'cleaned',
		cleaned_at: new Date().toISOString(),
		cleanup: {
			delete_status: deleteStatus,
			transaction_rows: 0,
			ledger_rows: 0,
			idempotency_rows: 0
		}
	};
	await atomicWriteJournal(journalPath, cleaned);
	return cleaned;
}

export async function checkoutWithRecovery({
	fetchImpl,
	baseUrl,
	cashier,
	body,
	journal,
	journalPath,
	config,
	runner,
	childEnv,
	secrets,
	repoRoot
}) {
	let definitive = null;
	let ambiguous = false;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			const result = await requestJson(fetchImpl, baseUrl, '/api/pos/transaction', {
				method: 'POST',
				auth: cashier,
				body
			});
			if (result.ok && result.body?.data?.transaction_id && result.body?.data?.buku_kas_id) {
				definitive = result.body.data;
				break;
			}
			if (result.status >= 500 || result.body === null) {
				ambiguous = true;
				continue;
			}
			throw new Error(`Checkout ditolak: HTTP ${result.status}`);
		} catch (error) {
			if (/Checkout ditolak/.test(String(error?.message))) throw error;
			ambiguous = true;
		}
	}
	if (!definitive && ambiguous) {
		const recovered = await lookupByIdempotency({
			journal,
			config,
			runner,
			childEnv,
			secrets,
			repoRoot
		});
		if (!recovered) throw new Error('Checkout ambigu dan lookup D1 tidak menemukan transaksi');
		definitive = { transaction_id: recovered.transaction_id, buku_kas_id: recovered.id };
	}
	if (!definitive) throw new Error('Checkout tidak menghasilkan identity definitif');
	const updated = {
		...journal,
		transaction_id: String(definitive.transaction_id),
		buku_kas_id: String(definitive.buku_kas_id),
		status: 'committed'
	};
	await atomicWriteJournal(journalPath, updated);
	return updated;
}

export async function runUat(
	inputOptions,
	{
		fetchImpl = fetch,
		socketFactory = openRawSocket,
		runner = createUatRtkRunner(),
		processEnv = process.env,
		configText,
		repoRoot = REPO_ROOT,
		workspaceRoot = WORKSPACE_ROOT,
		idempotencyFactory = () => `uat-live-${Date.now()}-${randomBytes(8).toString('hex')}`
	} = {}
) {
	const options = validateOptions(inputOptions);
	const secrets = await loadAllowlistedEnv(options.envFile, UAT_ENV_KEYS, { processEnv });
	requireSecrets(secrets);
	const childEnv = buildMinimalChildEnv(secrets, processEnv);
	const canonicalJournalDir = await canonicalizeExternalPath(options.journalDir, {
		repoRoot,
		workspaceRoot
	});
	await mkdir(canonicalJournalDir, { recursive: true, mode: 0o700 });
	await chmod(canonicalJournalDir, 0o700).catch(() => undefined);
	await canonicalizeExternalPath(canonicalJournalDir, {
		repoRoot,
		workspaceRoot,
		mustExist: true
	});
	const dirInfo = await stat(canonicalJournalDir);
	if (!dirInfo.isDirectory()) throw new Error('Journal path bukan directory');
	const journalPath = join(canonicalJournalDir, `uat-${options.branch}.json`);
	const config = validateD1Config(
		configText ?? (await readFile(resolve(repoRoot, CONFIG_FILE), 'utf8'))
	);
	const binding = BRANCH_BINDINGS[options.branch];
	const database = config.find((entry) => entry.binding === binding);
	if (!database) throw new Error('Shard branch tidak ditemukan');
	const existing = await readJournal(journalPath);
	if (existing && existing.status !== 'cleaned' && !options.cleanupOnly) {
		throw new Error(`Journal belum selesai; jalankan --cleanup-only untuk ${options.branch}`);
	}
	const cashierPassword = secrets.UAT_KASIR_PASSWORD || secrets.UAT_PASSWORD;
	const ownerPassword = secrets.UAT_OWNER_PASSWORD || secrets.UAT_PASSWORD;
	const cashierUsername = secrets.UAT_KASIR_USERNAME || 'kasir';
	const ownerUsername = secrets.UAT_OWNER_USERNAME || 'pemilik';
	let cashier;
	let owner;
	try {
		cashier = await login(
			fetchImpl,
			options.baseUrl,
			options.branch,
			cashierUsername,
			cashierPassword
		);
		owner = await login(fetchImpl, options.baseUrl, options.branch, ownerUsername, ownerPassword);
		if (cashier.user.role && cashier.user.role !== 'kasir')
			throw new Error('Role akun kasir tidak cocok');
		if (owner.user.role && owner.user.role !== 'pemilik')
			throw new Error('Role akun pemilik tidak cocok');
		if (options.cleanupOnly) {
			if (!existing || existing.status === 'cleaned')
				throw new Error('Tidak ada journal unresolved');
			const cleaned = await cleanupJournal({
				journalPath,
				journal: existing,
				owner,
				fetchImpl,
				baseUrl: options.baseUrl,
				config,
				runner,
				childEnv,
				secrets,
				repoRoot
			});
			return { ok: true, cleanupOnly: true, status: cleaned.status, journalPath };
		}
		const activeResult = await requestJson(
			fetchImpl,
			options.baseUrl,
			`/api/sesi-toko?branch=${encodeURIComponent(options.branch)}&is_active=true&limit=2`,
			{ auth: cashier }
		);
		if (!activeResult.ok) throw new Error(`Preflight sesi toko gagal: HTTP ${activeResult.status}`);
		const activeSessions = rows(activeResult.body);
		if (activeSessions.length !== 1) throw new HumanNeededError('active_store_session');
		const activeSessionId = String(activeSessions[0]?.id ?? '');
		if (!activeSessionId) throw new Error('Sesi toko aktif tidak memiliki ID');
		const productResult = await requestJson(
			fetchImpl,
			options.baseUrl,
			`/api/produk?branch=${encodeURIComponent(options.branch)}`,
			{ auth: cashier }
		);
		if (
			!productResult.ok ||
			!rows(productResult.body).some((product) => String(product?.id) === UAT_PRODUCT_ID)
		) {
			throw new Error('Produk UAT yang diizinkan tidak tersedia');
		}
		const rawSockets = await Promise.all([
			socketFactory({
				baseUrl: options.baseUrl,
				branch: options.branch,
				cookie: cashier.cookie,
				label: 'client-a'
			}),
			socketFactory({
				baseUrl: options.baseUrl,
				branch: options.branch,
				cookie: cashier.cookie,
				label: 'client-b'
			})
		]);
		const collectors = rawSockets.map(
			(socket, index) => new RealtimeCollector(socket, `client-${index + 1}`)
		);
		const idempotencyKey = idempotencyFactory();
		if (!IDEMPOTENCY_PATTERN.test(idempotencyKey))
			throw new Error('Generated idempotency key tidak valid');
		let journal = {
			base_url: options.baseUrl,
			branch: options.branch,
			configured_database_name: database.name,
			configured_database_id: database.id,
			idempotency_key: idempotencyKey,
			store_session_id: activeSessionId,
			status: 'pending',
			created_at: new Date().toISOString()
		};
		let journalCreated = false;
		try {
			journal = await atomicWriteJournal(journalPath, journal);
			journalCreated = true;
			const items = [{ product_id: UAT_PRODUCT_ID, jumlah: 1, add_on_ids: [] }];
			const quote = await requestJson(fetchImpl, options.baseUrl, '/api/pos/quote', {
				method: 'POST',
				auth: cashier,
				body: { items }
			});
			if (!quote.ok || !quote.body?.quote_token) {
				throw new Error(`Quote UAT gagal: HTTP ${quote.status}`);
			}
			const checkoutBody = {
				idempotency_key: idempotencyKey,
				nama_pelanggan: 'UAT Operasional',
				metode_bayar: 'tunai',
				cash_received: 10000,
				items,
				mode: 'online',
				quote_token: quote.body.quote_token
			};
			journal = await checkoutWithRecovery({
				fetchImpl,
				baseUrl: options.baseUrl,
				cashier,
				body: checkoutBody,
				journal,
				journalPath,
				config,
				runner,
				childEnv,
				secrets,
				repoRoot
			});
			const predicate = exactRealtimePredicate({
				branch: options.branch,
				transactionId: journal.transaction_id,
				bukuKasId: journal.buku_kas_id
			});
			await Promise.all(collectors.map((collector) => collector.waitFor(predicate)));
			journal = {
				...journal,
				status: 'realtime_verified',
				realtime_clients: 2,
				realtime_verified_at: new Date().toISOString()
			};
			await atomicWriteJournal(journalPath, journal);
			return {
				ok: true,
				status: 'passed',
				branch: options.branch,
				activeSessionId,
				realtimeClientsVerified: 2,
				journalPath
			};
		} finally {
			for (const collector of collectors) collector.close();
			if (journalCreated) {
				await cleanupJournal({
					journalPath,
					journal: (await readJournal(journalPath)) ?? journal,
					owner,
					fetchImpl,
					baseUrl: options.baseUrl,
					config,
					runner,
					childEnv,
					secrets,
					repoRoot
				});
			}
		}
	} finally {
		await Promise.allSettled([
			logout(fetchImpl, options.baseUrl, cashier),
			logout(fetchImpl, options.baseUrl, owner)
		]);
	}
}
