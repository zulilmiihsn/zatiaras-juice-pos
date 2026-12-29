import type { D1RestClient } from './legacyD1Client.ts';
import type { LegacyBranch, TransactionImportPlan } from './legacyD1Import.ts';

export function chunkLegacyTransactionPlans(
	plans: TransactionImportPlan[],
	options: { maxTransactions?: number; maxStatements?: number } = {}
): TransactionImportPlan[][] {
	const maxTransactions = options.maxTransactions ?? 10;
	const maxStatements = options.maxStatements ?? 80;
	if (maxTransactions < 1 || maxStatements < 10) {
		throw new Error('Ukuran chunk tidak valid');
	}
	const chunks: TransactionImportPlan[][] = [];
	let current: TransactionImportPlan[] = [];
	let stmtCount = 0;
	for (const plan of plans) {
		if (
			current.length > 0 &&
			(current.length >= maxTransactions || stmtCount + plan.statements.length > maxStatements)
		) {
			chunks.push(current);
			current = [];
			stmtCount = 0;
		}
		current.push(plan);
		stmtCount += plan.statements.length;
	}
	if (current.length > 0) chunks.push(current);
	return chunks;
}

async function inspectChunkState(
	client: D1RestClient,
	branch: LegacyBranch,
	chunk: TransactionImportPlan[]
): Promise<'none' | 'all_imported' | 'conflict'> {
	const ids = chunk.map((p) => p.headerId);
	const txs = chunk.map((p) => p.transactionId);
	const idPlaceholders = ids.map(() => '?').join(',');
	const txPlaceholders = txs.map(() => '?').join(',');
	const [imporRows, bkRows] = await Promise.all([
		client.query(
			`SELECT buku_kas_id, transaction_id FROM pos_impor_supabase WHERE cabang_id = ? AND (buku_kas_id IN (${idPlaceholders}) OR transaction_id IN (${txPlaceholders}))`,
			[branch, ...ids, ...txs]
		),
		client.query(
			`SELECT id, transaction_id FROM buku_kas WHERE cabang_id = ? AND (id IN (${idPlaceholders}) OR transaction_id IN (${txPlaceholders}))`,
			[branch, ...ids, ...txs]
		)
	]);
	if (imporRows.length === 0 && bkRows.length === 0) return 'none';
	const imporById = new Map(
		imporRows.map((r) => [String(r.buku_kas_id), String(r.transaction_id)])
	);
	const bkById = new Map(bkRows.map((r) => [String(r.id), String(r.transaction_id)]));
	const allExact =
		imporRows.length === chunk.length &&
		bkRows.length === chunk.length &&
		chunk.every(
			(p) =>
				imporById.get(p.headerId) === p.transactionId && bkById.get(p.headerId) === p.transactionId
		);
	return allExact ? 'all_imported' : 'conflict';
}

/**
 * Execute chunked atomic D1 REST batches with idempotent skip-on-retry and fail-closed conflict
 * detection. On an uncertain transport/timeout error, reads back chunk state before deciding.
 */
export async function applyLegacyImportChunks(
	client: D1RestClient,
	branch: LegacyBranch,
	chunks: TransactionImportPlan[][]
): Promise<{
	appliedChunks: number;
	skippedChunks: number;
	appliedHeaders: number;
	skippedHeaders: number;
	recoveredUncertainChunks: number;
}> {
	let appliedChunks = 0;
	let skippedChunks = 0;
	let appliedHeaders = 0;
	let skippedHeaders = 0;
	let recoveredUncertainChunks = 0;

	for (let i = 0; i < chunks.length; i++) {
		const chunk = chunks[i];
		const state = await inspectChunkState(client, branch, chunk);
		if (state === 'all_imported') {
			skippedChunks += 1;
			skippedHeaders += chunk.length;
			continue;
		}
		if (state === 'conflict') {
			throw new Error(
				`Konflik parsial atau duplikasi terdeteksi sebelum chunk ${i + 1}/${chunks.length}`
			);
		}
		const batchStatements = chunk.flatMap((plan) => plan.statements);
		try {
			await client.batch(batchStatements);
			appliedChunks += 1;
			appliedHeaders += chunk.length;
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (msg.includes('jaringan/timeout')) {
				const afterState = await inspectChunkState(client, branch, chunk);
				if (afterState === 'all_imported') {
					appliedChunks += 1;
					appliedHeaders += chunk.length;
					recoveredUncertainChunks += 1;
					continue;
				}
				if (afterState === 'conflict') {
					throw new Error(
						`Chunk ${i + 1}/${chunks.length} dalam kondisi parsial pasca-timeout; hentikan dan periksa D1`,
						{ cause: error }
					);
				}
			}
			throw error;
		}
	}
	return {
		appliedChunks,
		skippedChunks,
		appliedHeaders,
		skippedHeaders,
		recoveredUncertainChunks
	};
}
