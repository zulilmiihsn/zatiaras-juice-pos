import {
	selfTestTemp,
	selfTestConfig,
	makeFakeFetch,
	createFakeSocket,
	fakeD1Runner
} from './self-test-fakes.mjs';
import assert from 'node:assert/strict';
import { runUat } from './run.mjs';
import { readJournal, atomicWriteJournal } from './journal.mjs';
import { join } from 'node:path';
import { UAT_ENV_KEYS } from './config.mjs';
import { validateD1Config, CONFIG_FILE } from '../d1-backup.mjs';
import { lookupByIdempotency, createUatRunner } from './d1-lookup.mjs';
import { exactRealtimePredicate } from './realtime.mjs';

export async function assertMissingCredentialFailsBeforePreflight() {
	const box = await selfTestTemp();
	let requests = 0;
	try {
		await assert.rejects(
			() =>
				runUat(
					{
						live: true,
						baseUrl: 'https://example.test',
						branch: 'samarinda',
						journalDir: box.external
					},
					{
						fetchImpl: async () => {
							requests += 1;
							throw new Error('network must not run');
						},
						processEnv: { UAT_PASSWORD: 'p' },
						configText: selfTestConfig(),
						repoRoot: box.repo,
						workspaceRoot: box.workspace
					}
				),
			/CLOUDFLARE_API_TOKEN/
		);
		assert.equal(requests, 0);
	} finally {
		await box.cleanup();
	}
}

export async function assertActiveSessionFailClosed(activeSessions) {
	const box = await selfTestTemp();
	let checkoutCalls = 0;
	try {
		await assert.rejects(
			() =>
				runUat(
					{
						live: true,
						baseUrl: 'https://example.test',
						branch: 'samarinda',
						journalDir: box.external
					},
					{
						fetchImpl: makeFakeFetch({
							activeSessions,
							onCheckout: () => {
								checkoutCalls += 1;
							}
						}),
						processEnv: {
							UAT_PASSWORD: 'p',
							CLOUDFLARE_API_TOKEN: 't',
							CLOUDFLARE_ACCOUNT_ID: 'a'
						},
						configText: selfTestConfig(),
						repoRoot: box.repo,
						workspaceRoot: box.workspace
					}
				),
			/human_needed: active_store_session/
		);
		assert.equal(checkoutCalls, 0);
		assert.equal(await readJournal(join(box.external, 'uat-samarinda.json')), null);
	} finally {
		await box.cleanup();
	}
}

export async function assertFullFakeRunAndExactRealtime() {
	const box = await selfTestTemp();
	const sockets = [createFakeSocket(), createFakeSocket()];
	const socketQueue = [...sockets];
	let emitted = false;
	const calls = [];
	try {
		const resultPromise = runUat(
			{
				live: true,
				baseUrl: 'https://example.test',
				branch: 'samarinda',
				journalDir: box.external
			},
			{
				fetchImpl: makeFakeFetch({
					onCheckout() {
						const journalPath = join(box.external, 'uat-samarinda.json');
						readJournal(journalPath).then((journal) => {
							assert.equal(journal.status, 'pending');
							for (const socket of sockets) {
								socket.emit({
									branch_id: 'samarinda',
									table: 'buku_kas',
									action: 'insert',
									transaction_id: 'unrelated'
								});
								socket.emit({
									branch_id: 'samarinda',
									table: 'buku_kas',
									action: 'insert',
									id: 'ledger-1',
									transaction_id: 'tx-1'
								});
							}
							emitted = true;
						});
					}
				}),
				socketFactory: async () => socketQueue.shift(),
				runner: fakeD1Runner({ rowsSequence: [[], []], capture: calls }),
				processEnv: {
					PATH: 'safe-path',
					UNRELATED_SECRET: 'must-not-inherit',
					UAT_PASSWORD: 'p',
					CLOUDFLARE_API_TOKEN: 't',
					CLOUDFLARE_ACCOUNT_ID: 'a'
				},
				configText: selfTestConfig(),
				repoRoot: box.repo,
				workspaceRoot: box.workspace,
				idempotencyFactory: () => 'uat-live-1700000000000-0123456789abcdef'
			}
		);
		const result = await resultPromise;
		assert.equal(result.ok, true);
		assert.equal(emitted, true);
		const journal = await readJournal(join(box.external, 'uat-samarinda.json'));
		assert.equal(journal.status, 'cleaned');
		for (const call of calls) {
			assert.equal(Object.hasOwn(call.options.env, 'UNRELATED_SECRET'), false);
			assert.deepEqual(
				Object.keys(call.options.env)
					.filter((key) => UAT_ENV_KEYS.includes(key))
					.sort(),
				['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'UAT_PASSWORD']
			);
		}
	} finally {
		await box.cleanup();
	}
}

export async function assertAmbiguousRecoveryAndIdentityMismatch() {
	const box = await selfTestTemp();
	try {
		const journal = {
			branch: 'samarinda',
			configured_database_name: 'db-samarinda',
			configured_database_id: '10000000-0000-4000-8000-000000000001',
			idempotency_key: 'uat-live-1700000000000-0123456789abcdef'
		};
		const config = validateD1Config(selfTestConfig());
		const recovered = await lookupByIdempotency({
			journal,
			config,
			runner: fakeD1Runner({
				rowsSequence: [[{ transaction_id: 'tx-1', id: 'ledger-1' }]]
			}),
			childEnv: {},
			secrets: {},
			repoRoot: box.repo
		});
		assert.deepEqual(recovered, { transaction_id: 'tx-1', id: 'ledger-1' });
		await assert.rejects(
			() =>
				lookupByIdempotency({
					journal,
					config,
					runner: fakeD1Runner({ mismatch: true }),
					childEnv: {},
					secrets: {},
					repoRoot: box.repo
				}),
			/identitas|Identitas/i
		);
	} finally {
		await box.cleanup();
	}
}

export async function assertCleanupOnlyWithoutTransactionAnd404ResidueRules() {
	const box = await selfTestTemp();
	const options = {
		live: true,
		cleanupOnly: true,
		baseUrl: 'https://example.test',
		branch: 'samarinda',
		journalDir: box.external
	};
	const processEnv = {
		UAT_PASSWORD: 'p',
		CLOUDFLARE_API_TOKEN: 't',
		CLOUDFLARE_ACCOUNT_ID: 'a'
	};
	const journalPath = join(box.external, 'uat-samarinda.json');
	const baseJournal = {
		base_url: options.baseUrl,
		branch: options.branch,
		configured_database_name: 'db-samarinda',
		configured_database_id: '10000000-0000-4000-8000-000000000001',
		idempotency_key: 'uat-live-1700000000000-0123456789abcdef',
		status: 'pending'
	};
	try {
		await atomicWriteJournal(journalPath, baseJournal);
		const clean = await runUat(options, {
			fetchImpl: makeFakeFetch(),
			runner: fakeD1Runner({ rowsSequence: [[], []] }),
			processEnv,
			configText: selfTestConfig(),
			repoRoot: box.repo,
			workspaceRoot: box.workspace
		});
		assert.equal(clean.status, 'cleaned');
		await atomicWriteJournal(journalPath, { ...baseJournal, transaction_id: 'tx-1' });
		const accepted404 = await runUat(options, {
			fetchImpl: makeFakeFetch({ deleteStatus: 404 }),
			runner: fakeD1Runner({ rowsSequence: [[]] }),
			processEnv,
			configText: selfTestConfig(),
			repoRoot: box.repo,
			workspaceRoot: box.workspace
		});
		assert.equal(accepted404.status, 'cleaned');
		await atomicWriteJournal(journalPath, { ...baseJournal, transaction_id: 'tx-1' });
		await assert.rejects(
			() =>
				runUat(options, {
					fetchImpl: makeFakeFetch({ deleteStatus: 404, ledgerResidue: [{ id: 'ledger-1' }] }),
					runner: fakeD1Runner({ rowsSequence: [[]] }),
					processEnv,
					configText: selfTestConfig(),
					repoRoot: box.repo,
					workspaceRoot: box.workspace
				}),
			/residue/
		);
		const retained = await readJournal(journalPath);
		assert.notEqual(retained.status, 'cleaned');
	} finally {
		await box.cleanup();
	}
}

export async function runSelfTest() {
	const safePredicate = exactRealtimePredicate({
		branch: 'samarinda',
		transactionId: 'tx-1',
		bukuKasId: 'ledger-1'
	});
	assert.equal(
		safePredicate({
			branch_id: 'samarinda',
			table: 'buku_kas',
			action: 'insert',
			transaction_id: 'other'
		}),
		false
	);
	assert.equal(
		safePredicate({
			branch_id: 'samarinda',
			table: 'buku_kas',
			action: 'insert',
			id: 'ledger-1'
		}),
		true
	);
	const spawnCapture = [];
	const uatRunner = createUatRunner({
		spawn(command, args, options) {
			spawnCapture.push({ command, args, options });
			return { status: 0, stdout: '{}', stderr: '' };
		}
	});
	await uatRunner(
		['pnpm', 'exec', 'wrangler', 'd1', 'info', 'db', '--config', CONFIG_FILE, '--json'],
		{}
	);
	assert.equal(spawnCapture[0].command, process.execPath);
	assert.match(spawnCapture[0].args[0], /wrangler/);
	assert.deepEqual(spawnCapture[0].args.slice(1, 4), ['d1', 'info', 'db']);
	assert.equal(spawnCapture[0].options.shell, false);
	await assert.rejects(
		() =>
			uatRunner([
				'pnpm',
				'exec',
				'wrangler',
				'd1',
				'execute',
				'db',
				'--remote',
				'--json',
				'--command',
				'DELETE FROM buku_kas'
			]),
		/hanya SELECT/
	);
	await assertMissingCredentialFailsBeforePreflight();
	await assertActiveSessionFailClosed([]);
	await assertActiveSessionFailClosed([{ id: 'a' }, { id: 'b' }]);
	await assertFullFakeRunAndExactRealtime();
	await assertAmbiguousRecoveryAndIdentityMismatch();
	await assertCleanupOnlyWithoutTransactionAnd404ResidueRules();
	console.log('PASS UAT live safety self-test');
}
