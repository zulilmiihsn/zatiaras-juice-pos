import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const branches = ['samarinda', 'balikpapan', 'berau'];
const day = 86_400_000;
const d1ReadCap = 5_000_000;
const d1WriteCap = 100_000;

const number = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const count = (value) => number(value) && Number.isSafeInteger(value);
const dateAt = (value) => {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
	const time = Date.parse(value + 'T00:00:00Z');
	return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time : NaN;
};
const dayName = (time) => new Date(time).toISOString().slice(0, 10);

function peak(rows, field, cap) {
	const valid = rows.filter((row) => count(row[field]));
	if (!valid.length) return null;
	const highest = valid.reduce((a, b) => (a[field] >= b[field] ? a : b));
	return {
		utcDate: highest.utcDate,
		used: highest[field],
		remaining: Math.max(0, cap - highest[field]),
		ofLimitPct: Math.round((highest[field] / cap) * 1000) / 10
	};
}

function growth(rows, field) {
	const valid = rows.filter((row) => count(row[field]));
	if (valid.length < 2) return null;
	const [first, last] = [valid[0], valid.at(-1)];
	return {
		fromUtc: first.utcDate,
		toUtc: last.utcDate,
		latestBytes: last[field],
		changeBytes: last[field] - first[field]
	};
}

export function summarizeFreeTier(input, now = Date.now()) {
	const last = dateAt(input?.throughUtc);
	const today = dateAt(dayName(now));
	if (!Number.isFinite(last) || last >= today)
		throw new Error('throughUtc harus tanggal UTC lengkap, sebelum hari ini.');
	const dates = Array.from({ length: 7 }, (_, i) => dayName(last - (6 - i) * day));
	const accounts = Array.isArray(input.accounts) ? input.accounts : [];
	if (!input.branchAccounts || typeof input.branchAccounts !== 'object')
		throw new Error('branchAccounts harus memetakan cabang ke label akun.');
	const labels = new Set();
	const reports = accounts.map((account) => {
		if (
			!account ||
			typeof account.label !== 'string' ||
			!account.label.trim() ||
			labels.has(account.label)
		)
			throw new Error('Label akun harus unik dan tidak kosong.');
		labels.add(account.label);
		const matchingBranches = branches.filter(
			(branch) => input.branchAccounts[branch] === account.label
		);
		const days = new Map();
		for (const row of account.days ?? []) {
			if (!row || !Number.isFinite(dateAt(row.utcDate)) || days.has(row.utcDate))
				throw new Error('Tanggal metrik akun invalid atau ganda.');
			days.set(row.utcDate, row);
		}
		const rows = dates.map((utcDate) => days.get(utcDate) ?? { utcDate });
		const reads = peak(rows, 'd1RowsRead', d1ReadCap);
		const writes = peak(rows, 'd1RowsWritten', d1WriteCap);
		const missingD1Days = rows
			.filter((row) => !count(row.d1RowsRead) || !count(row.d1RowsWritten))
			.map((row) => row.utcDate);
		const requestSources = Array.isArray(account.periodicRequests) ? account.periodicRequests : [];
		const periodicRequests = requestSources
			.filter((entry) => typeof entry?.endpoint === 'string' && count(entry.requests))
			.map(({ endpoint, requests, observedD1RowsRead }) => ({
				endpoint,
				requests,
				observedD1RowsRead: count(observedD1RowsRead) ? observedD1RowsRead : null
			}))
			.sort(
				(a, b) =>
					(b.observedD1RowsRead ?? -1) - (a.observedD1RowsRead ?? -1) || b.requests - a.requests
			);
		return {
			account: account.label,
			branches: matchingBranches,
			missingD1Days,
			reads,
			writes,
			doStorage: growth(rows, 'doStoredBytes'),
			r2Storage: growth(rows, 'r2StoredBytes'),
			periodicRequests,
			d1Coverage: missingD1Days.length ? 'incomplete' : 'complete'
		};
	});
	return {
		fromUtc: dates[0],
		throughUtc: dates.at(-1),
		reset: '00:00 UTC / 08:00 WITA',
		d1DailyCaps: { reads: d1ReadCap, writes: d1WriteCap },
		unmappedBranches: branches.filter((branch) => !labels.has(input.branchAccounts[branch])),
		accounts: reports
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		if (process.argv.length !== 3)
			throw new Error('Gunakan: node scripts/free-tier-baseline.mjs <metrik.json>');
		const data = JSON.parse(await readFile(process.argv[2], 'utf8'));
		console.log(JSON.stringify(summarizeFreeTier(data), null, 2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
