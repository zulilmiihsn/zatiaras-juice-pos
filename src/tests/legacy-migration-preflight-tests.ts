import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { classifyLegacyHeaders } from '../lib/server/legacyMigrationPreflight.ts';

const row = (id: string, transactionId: string, amount: number, time: string) => ({
	id,
	transactionId,
	amount,
	time
});

test('membatasi periode WITA inklusif dan mengelompokkan kecocokan tanpa menandai aman impor', () => {
	const result = classifyLegacyHeaders(
		[
			row('before', 'a', 1000, '2026-11-13T15:59:59Z'),
			row('same', 'b', 2000, '2026-11-13T16:00:00Z'),
			row('new', 'c', 3000, '2026-12-05T15:59:59Z'),
			row('after', 'd', 4000, '2026-12-05T16:00:00Z')
		],
		[row('same', 'b', 2000, '2026-11-13T16:00:00Z')],
		{ start: '2026-11-14', end: '2026-12-05' }
	);
	assert.deepEqual(result, { matched: 1, unmatched: 1, conflicts: 0, excluded: 2 });
});

test('konflik nominal, waktu, transaksi dan ID tidak dianggap sama', () => {
	const s = [row('one', 'a', 1000, '2026-11-14T01:00:00Z')];
	assert.equal(
		classifyLegacyHeaders(s, [row('one', 'a', 2000, s[0].time)], {
			start: '2026-11-14',
			end: '2026-12-05'
		}).conflicts,
		1
	);
	assert.equal(
		classifyLegacyHeaders(s, [row('other', 'a', 1000, s[0].time)], {
			start: '2026-11-14',
			end: '2026-12-05'
		}).conflicts,
		1
	);
	assert.equal(
		classifyLegacyHeaders(s, [row('one', 'b', 1000, s[0].time)], {
			start: '2026-11-14',
			end: '2026-12-05'
		}).conflicts,
		1
	);
});

test('pecahan sub-milidetik tidak hilang saat membandingkan waktu', () => {
	const source = row('one', 'a', 1, '2026-11-14T00:00:00.000001Z');
	const target = row('one', 'a', 1, '2026-11-14T00:00:00.000002Z');
	assert.equal(
		classifyLegacyHeaders([source], [target], { start: '2026-11-14', end: '2026-12-05' }).conflicts,
		1
	);
});

test('menolak sumber duplikat, tanggal ambigu, nominal tidak valid, dan periode tidak valid', () => {
	const a = row('one', 'a', 1000, '2026-11-14T01:00:00Z');
	const bounds = { start: '2026-11-14', end: '2026-12-05' };
	assert.throws(() => classifyLegacyHeaders([a, a], [], bounds));
	assert.throws(() => classifyLegacyHeaders([row('one', 'a', -1, a.time)], [], bounds));
	assert.throws(() =>
		classifyLegacyHeaders([row('one', 'a', 1, '2026-02-30T00:00:00Z')], [], bounds)
	);
	assert.throws(() =>
		classifyLegacyHeaders([row('one', 'a', 1000, '2026-11-14 01:00:00')], [], bounds)
	);
	assert.throws(() => classifyLegacyHeaders([], [], { start: '2026-02-30', end: '2026-12-05' }));
	assert.throws(() => classifyLegacyHeaders([], [], { start: '2026-12-06', end: '2026-12-05' }));
});
