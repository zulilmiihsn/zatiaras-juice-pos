/** Header comparison only. Unmatched rows still require detail, session, archive and financial review. */
export interface LegacyHeader {
	id: string;
	transactionId: string | null;
	amount: number;
	time: string;
}

function dateBoundary(value: string): number {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('Tanggal periode tidak valid');
	const timestamp = Date.parse(`${value}T00:00:00Z`);
	if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value) {
		throw new Error('Tanggal periode tidak valid');
	}
	return timestamp - 8 * 60 * 60 * 1000;
}

function validateHeader(row: LegacyHeader): number {
	if (
		typeof row.id !== 'string' ||
		!row.id.trim() ||
		(row.transactionId !== null &&
			(typeof row.transactionId !== 'string' || !row.transactionId.trim())) ||
		!Number.isSafeInteger(row.amount) ||
		row.amount < 0 ||
		typeof row.time !== 'string' ||
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(row.time)
	) {
		throw new Error('Header migrasi tidak valid');
	}
	dateBoundary(row.time.slice(0, 10));
	const timestamp = Date.parse(row.time);
	if (!Number.isFinite(timestamp)) throw new Error('Waktu header migrasi tidak valid');
	return timestamp;
}

function fractionAfterMilliseconds(time: string): string {
	const fraction = time.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/)?.[1] ?? '';
	return fraction.slice(3).replace(/0+$/, '');
}

/**
 * Bandingkan header dengan rentang tanggal bisnis WITA. Kecocokan di sini bukan
 * bukti kesamaan seluruh field; konflik atau ketidakcocokan tetap memerlukan review.
 */
export function classifyLegacyHeaders(
	source: LegacyHeader[],
	target: LegacyHeader[],
	period: { start: string; end: string }
): { matched: number; unmatched: number; conflicts: number; excluded: number } {
	const start = dateBoundary(period.start);
	const end = dateBoundary(period.end);
	if (end < start) throw new Error('Periode migrasi terbalik');
	const targetById = new Map<string, LegacyHeader>();
	const targetByTransaction = new Map<string, LegacyHeader>();
	for (const row of target) {
		validateHeader(row);
		if (targetById.has(row.id)) throw new Error('ID target duplikat');
		targetById.set(row.id, row);
		if (row.transactionId) {
			if (targetByTransaction.has(row.transactionId))
				throw new Error('ID transaksi target duplikat');
			targetByTransaction.set(row.transactionId, row);
		}
	}
	const seenId = new Set<string>();
	const seenTransaction = new Set<string>();
	const result = { matched: 0, unmatched: 0, conflicts: 0, excluded: 0 };
	for (const row of source) {
		const timestamp = validateHeader(row);
		if (seenId.has(row.id) || (row.transactionId && seenTransaction.has(row.transactionId))) {
			throw new Error('Header sumber duplikat');
		}
		seenId.add(row.id);
		if (row.transactionId) seenTransaction.add(row.transactionId);
		if (timestamp < start || timestamp >= end + 24 * 60 * 60 * 1000) {
			result.excluded++;
			continue;
		}
		const byId = targetById.get(row.id);
		const byTransaction = row.transactionId
			? targetByTransaction.get(row.transactionId)
			: undefined;
		if (!byId && !byTransaction) result.unmatched++;
		else if (
			byId &&
			(!byTransaction || byTransaction === byId) &&
			byId.transactionId === row.transactionId &&
			byId.amount === row.amount &&
			Date.parse(byId.time) === timestamp &&
			fractionAfterMilliseconds(byId.time) === fractionAfterMilliseconds(row.time)
		)
			result.matched++;
		else result.conflicts++;
	}
	return result;
}
