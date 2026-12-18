import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeFreeTier } from './free-tier-baseline.mjs';

test('shared accounts use one budget and missing days are not counted as zero', () => {
	const report = summarizeFreeTier(
		{
			throughUtc: '2026-12-13',
			branchAccounts: { samarinda: 'A', berau: 'A', balikpapan: 'B' },
			accounts: [
				{
					label: 'A',
					days: [
						{
							utcDate: '2026-12-08',
							d1RowsRead: 200,
							d1RowsWritten: 20,
							doStoredBytes: 10,
							r2StoredBytes: 20
						},
						{
							utcDate: '2026-12-12',
							d1RowsRead: 4_500_000,
							d1RowsWritten: 80_000,
							doStoredBytes: 15,
							r2StoredBytes: 32
						}
					],
					periodicRequests: [
						{ endpoint: '/antrean', requests: 4 },
						{ endpoint: '/status', requests: 2, observedD1RowsRead: 7 }
					]
				}
			]
		},
		Date.parse('2026-12-14T04:00Z')
	);
	assert.deepEqual(report.accounts[0].branches, ['samarinda', 'berau']);
	assert.deepEqual(report.unmappedBranches, ['balikpapan']);
	assert.equal(report.accounts[0].missingD1Days.length, 5);
	assert.equal(report.accounts[0].reads.remaining, 500_000);
	assert.equal(report.accounts[0].writes.ofLimitPct, 80);
	assert.equal(report.accounts[0].doStorage.changeBytes, 5);
	assert.equal(report.accounts[0].r2Storage.changeBytes, 12);
	assert.equal(report.accounts[0].periodicRequests[0].endpoint, '/status');
});

test('current date, duplicate dates and duplicate account labels cannot fake a complete sample', () => {
	const now = Date.parse('2026-12-14T04:00Z');
	const input = { throughUtc: '2026-12-14', branchAccounts: {}, accounts: [] };
	assert.throws(() => summarizeFreeTier(input, now), /tanggal UTC/);
	input.throughUtc = '2026-12-13';
	input.accounts = [
		{ label: 'A', days: [{ utcDate: input.throughUtc }, { utcDate: input.throughUtc }] }
	];
	assert.throws(() => summarizeFreeTier(input, now), /ganda/);
	input.accounts = [{ label: 'A' }, { label: 'A' }];
	assert.throws(() => summarizeFreeTier(input, now), /unik/);
});
