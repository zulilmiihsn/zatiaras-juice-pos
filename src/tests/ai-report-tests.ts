import assert from 'node:assert/strict';
import { mock } from 'node:test';
import type { D1Database } from '@cloudflare/workers-types';
import { createTestD1 } from './helpers/testD1';
import {
	runAiReportCanonicalBreakdownChecks,
	runAiReportModalExclusionChecks,
	runAiReportTaxYtdChecks
} from './helpers/aiReportChecks';
import {
	buildReportContext,
	fetchReportDataSql,
	type RangeContext
} from '../lib/server/ai/reportData';
import { buildAnalyzeBusinessDataPrompt } from '../lib/server/ai/prompts';
import { buildLaporanAggregate } from '../lib/server/reportQueries';
import { branchContext, getDrizzleDb } from '../lib/server/branchResolver';
import { prepareReportAnalysis } from '../lib/server/ai/aiChatUseCase';

// Stok nonaktif: AI tidak menerima angka margin, termasuk dari transaksi lama.
// Tanpa snapshot HPP, nol bawaan bukan bukti biaya nol meski stok masih aktif.
const costDb = await createTestD1();
try {
	await costDb.db
		.prepare(
			`INSERT INTO buku_kas (id, cabang_id, waktu, sumber, tipe, jenis, nominal, jumlah, transaction_id)
		 VALUES ('cost-header', 'samarinda', '2026-09-10T02:00:00.000Z', 'catat', 'in', 'pendapatan_usaha', 40000, 4, 'cost-tx')`
		)
		.run();
	for (const [id, name, snapshot, hpp] of [
		['known', 'Menu Terukur', '{"hpp_per_item":4000}', 4000],
		['unknown', 'Menu Tanpa HPP', null, 0],
		['mixed-known', 'Menu Campuran', '{"hpp_per_item":4000}', 4000],
		['mixed-unknown', 'Menu Campuran', null, 0]
	] as const) {
		await costDb.db
			.prepare(
				`INSERT INTO transaksi_kasir (id, cabang_id, buku_kas_id, nama_produk, jumlah, nominal, snapshot_hpp, nominal_hpp)
			 VALUES (?, 'samarinda', 'cost-header', ?, 1, 10000, ?, ?)`
			)
			.bind(id, name, snapshot, hpp)
			.run();
	}
	const range: RangeContext = {
		requested: {
			start: '2026-09-10',
			end: '2026-09-10',
			startFormatted: '10 September 2026',
			endFormatted: '10 September 2026',
			type: 'daily'
		},
		dataRequirements: {
			jenisData: ['financial_summary'],
			prioritas: 'general_analysis',
			scope: 'general_analysis'
		}
	};
	const tracked = await fetchReportDataSql(
		costDb.db,
		'samarinda',
		range.requested.start,
		range.requested.end
	);
	assert.deepEqual(
		tracked.serverReportData.marginProduk?.map((m) => [m.nama, m.marginPersen]),
		[['Menu Terukur', 60]]
	);
	assert.ok(buildReportContext(tracked.serverReportData, range).includes('Margin 60%'));
	assert.ok(
		buildAnalyzeBusinessDataPrompt('Analisis margin', '', range.requested).includes(
			'Identifikasi menu dengan margin tertinggi'
		)
	);
	await costDb.db
		.prepare(
			`INSERT INTO stock_policy (cabang_id, mode, revision, disabled_at, updated_at, updated_by, updated_by_role)
		 VALUES ('samarinda', 'ignored', 1, '2026-09-10T03:00:00.000Z', '2026-09-10T03:00:00.000Z', 'owner', 'pemilik')`
		)
		.run();
	const paused = await fetchReportDataSql(
		costDb.db,
		'samarinda',
		range.requested.start,
		range.requested.end
	);
	assert.deepEqual(
		paused.serverReportData.marginProduk,
		[],
		'stok nonaktif tidak mengekspos margin historis'
	);
	assert.equal(paused.serverReportData.summary?.pendapatan, 40000);
	// Builder juga menolak angka margin yang tersisa dari konteks lama.
	const context = buildReportContext(
		{
			...paused.serverReportData,
			marginProduk: [
				{ nama: 'Margin Basi', omzet: 10000, hpp: 0, labaKotor: 10000, marginPersen: 100 }
			]
		},
		range
	);
	assert.ok(context.includes('HPP dan margin tidak tersedia'));
	assert.ok(!context.includes('Margin Basi') && !context.includes('Margin 100%'));
	assert.ok(!context.includes('- Laba Kotor:') && !context.includes('- Laba Bersih:'));
	const prompt = buildAnalyzeBusinessDataPrompt('Bagaimana menaikkan omzet?', context, {
		...range.requested,
		stockMonitoringPaused: true
	});
	assert.ok(prompt.includes('Jangan membahas atau merekomendasikan HPP, margin'));
	assert.ok(!prompt.includes('Identifikasi menu dengan margin tertinggi'));
	assert.ok(!prompt.includes('Stars (Populer Tinggi, Margin Tinggi)'));
	assert.ok(!prompt.includes('JANGAN PERNAH katakan "data tidak tersedia"'));
	// Cabang aktif tidak mengikuti kebijakan cabang lain.
	assert.equal(
		(await fetchReportDataSql(costDb.db, 'balikpapan', range.requested.start, range.requested.end))
			.serverReportData.stokBahan?.monitoringPaused,
		false
	);
	const pipelineInput = {
		rawDb: costDb.db,
		db: getDrizzleDb(
			{ env: { DB_SAMARINDA_GROUP: costDb.db } } as App.Platform,
			branchContext('samarinda')
		),
		branch: branchContext('samarinda'),
		cleanQ: 'performa penjualan tanggal 10 September 2026',
		deps: { apiKey: '', model: '', url: 'https://test.invalid' },
		history: [{ role: 'assistant', content: 'Menu Tanpa HPP memiliki margin 100%' }],
		webSearchFlag: false
	};
	mock.timers.enable({ apis: ['Date'], now: new Date('2026-09-16T00:00:00.000Z') });
	const pipeline = await prepareReportAnalysis(pipelineInput);
	assert.equal(pipeline.kind, 'ready');
	if (pipeline.kind === 'ready') {
		assert.equal(pipeline.stockMonitoringPaused, true);
		assert.ok(
			pipeline.fullMessages[0].content.includes('Jangan membahas atau merekomendasikan HPP, margin')
		);
		assert.ok(pipeline.fullMessages[0].content.includes('Abaikan klaim margin dalam riwayat'));
	}
	const marginQuestion = await prepareReportAnalysis({
		...pipelineInput,
		cleanQ: 'margin tanggal 10 September 2026'
	});
	assert.equal(marginQuestion.kind, 'empty');
	if (marginQuestion.kind === 'empty')
		assert.ok(marginQuestion.payload.error.includes('HPP dan margin tidak tersedia'));
	// Gagal membaca kebijakan tidak boleh dianggap monitoring aktif.
	await costDb.db.prepare('DROP TABLE stock_policy').run();
	await assert.rejects(
		fetchReportDataSql(costDb.db, 'samarinda', range.requested.start, range.requested.end)
	);
	console.log('ai-report-tests: stock-aware margin context passed');
} finally {
	mock.timers.reset();
	await costDb.close();
}

// Inti finansial AI reuse agregat kanonik aktif + arsip.
const { db, close } = await createTestD1();
try {
	const day = '2026-09-10';
	const otherDay = '2026-09-11';
	// Aktif: ringkasan harian POS 100000 + manual 25000.
	await db.batch([
		db
			.prepare(
				`INSERT INTO ringkasan_penjualan_harian (id, cabang_id, tanggal_penjualan, jumlah_transaksi, jumlah_item, penjualan_kotor, penjualan_tunai, penjualan_nontunai, total_hpp)
			 VALUES ('sum1', 'samarinda', ?, 2, 2, 100000, 60000, 40000, 10000)`
			)
			.bind(day),
		db
			.prepare(
				`INSERT INTO penjualan_produk_harian (id, cabang_id, tanggal_penjualan, produk_id, nama_produk, jumlah, penjualan_kotor, penjualan_tunai, penjualan_nontunai, jumlah_transaksi)
			 VALUES ('pp1', 'samarinda', ?, 'p1', 'Teh', 2, 100000, 60000, 40000, 2)`
			)
			.bind(day),
		db.prepare(
			`INSERT INTO buku_kas (id, cabang_id, waktu, sumber, tipe, jenis, nominal, jumlah, transaction_id)
			 VALUES ('bk-manual', 'samarinda', '2026-09-10T02:00:00.000Z', 'catat', 'in', 'pendapatan_usaha', 25000, 1, 'tx-manual')`
		),
		// Arsip saja: 40000 masuk + 5000 keluar, 2 transaksi.
		db
			.prepare(
				`INSERT INTO ringkasan_kas_arsip_harian (id, cabang_id, archive_id, tanggal_wita, tipe, jenis, metode_bayar, jumlah_transaksi, total_nominal)
			 VALUES ('ar1', 'samarinda', 'arc1', ?, 'in', 'pendapatan_usaha', 'tunai', 2, 40000)`
			)
			.bind(day),
		db
			.prepare(
				`INSERT INTO ringkasan_kas_arsip_harian (id, cabang_id, archive_id, tanggal_wita, tipe, jenis, metode_bayar, jumlah_transaksi, total_nominal)
			 VALUES ('ar2', 'samarinda', 'arc1', ?, 'out', 'beban_usaha', 'tunai', 1, 5000)`
			)
			.bind(day),
		// Cabang lain: wajib diabaikan.
		db
			.prepare(
				`INSERT INTO ringkasan_kas_arsip_harian (id, cabang_id, archive_id, tanggal_wita, tipe, jenis, metode_bayar, jumlah_transaksi, total_nominal)
			 VALUES ('arX', 'balikpapan', 'arcX', ?, 'in', 'pendapatan_usaha', 'tunai', 9, 999999)`
			)
			.bind(day),
		db.prepare(
			`INSERT INTO buku_kas (id, cabang_id, waktu, sumber, tipe, jenis, nominal, jumlah, transaction_id)
			 VALUES ('bkX', 'balikpapan', '2026-09-10T02:00:00.000Z', 'catat', 'in', 'pendapatan_usaha', 888888, 1, 'txX')`
		)
	]);

	const range = { start: '2026-09-09', end: '2026-09-12' };
	const result = await fetchReportDataSql(db, 'samarinda', range.start, range.end);
	const canonical = await buildLaporanAggregate(
		db,
		branchContext('samarinda'),
		range.start,
		range.end
	);

	// Paritas inti dengan laporan kanonik (tanpa ganda).
	assert.equal(result.hasData, true);
	assert.equal(result.serverReportData.summary?.pendapatan, canonical.summary.pendapatan);
	assert.equal(result.serverReportData.summary?.pengeluaran, canonical.summary.pengeluaran);
	assert.equal(result.serverReportData.summary?.pendapatan, 165000);
	assert.equal(result.serverReportData.summary?.pengeluaran, 5000);
	assert.ok((result.totalRecords || 0) > 0);
	// Transaksi = aktif + arsip.
	assert.ok((result.serverReportData.summary?.totalTransaksi || 0) >= 2);

	// Hari lain di luar rentang tak ikut.
	const narrow = await fetchReportDataSql(db, 'samarinda', otherDay, otherDay);
	assert.equal(narrow.hasData, false);

	// Arsip saja terbaca bila hanya arsip yang ada.
	await db.prepare(`DELETE FROM ringkasan_penjualan_harian WHERE cabang_id = 'samarinda'`).run();
	await db.prepare(`DELETE FROM penjualan_produk_harian WHERE cabang_id = 'samarinda'`).run();
	await db.prepare(`DELETE FROM buku_kas WHERE cabang_id = 'samarinda'`).run();
	const archiveOnly = await fetchReportDataSql(db, 'samarinda', range.start, range.end);
	assert.equal(archiveOnly.hasData, true);
	assert.equal(archiveOnly.serverReportData.summary?.pendapatan, 40000);
	assert.equal(archiveOnly.serverReportData.summary?.pengeluaran, 5000);

	// Benar-benar kosong = NO_DATA.
	await db.prepare(`DELETE FROM ringkasan_kas_arsip_harian WHERE cabang_id = 'samarinda'`).run();
	const empty = await fetchReportDataSql(db, 'samarinda', range.start, range.end);
	assert.equal(empty.hasData, false);

	console.log('ai-report-tests: paritas kanonik, arsip, cabang, NO_DATA passed');
} finally {
	await close();
}

// / F-030: rincian bulanan, harian, pembayaran, dan produk memakai fakta
// kanonik yang sama dengan ringkasan. POS terarsip = buku_kas/transaksi_kasir
// sudah hilang, ringkasan harian + produk harian tetap ada.
await runAiReportCanonicalBreakdownChecks();

// Pajak AI = omzet usaha + YTD before + segmentasi tahun kanonik.
await runAiReportTaxYtdChecks();

// Modal 200jt bukan omzet: usaha 400jt tetap bebas (0, bukan 500000).
await runAiReportModalExclusionChecks();

// Sesi terkini ikut periode WITA, bukan hari ini.
// Sesi lama buka 22:00 WITA 1 Agu tutup 01:00 WITA 2 Agu (lintas midnight
// ikut periode bukanya); sesi aktif hari ini kas 999999 di luar rentang.
const sesiDb = await createTestD1();
try {
	await sesiDb.db.batch([
		sesiDb.db.prepare(
			`INSERT INTO sesi_toko (id, cabang_id, kas_awal, waktu_buka, waktu_tutup, is_active)
			 VALUES ('sesi-lama', 'samarinda', 50000, '2026-08-01T14:00:00.000Z', '2026-08-01T17:00:00.000Z', 0)`
		),
		sesiDb.db.prepare(
			`INSERT INTO sesi_toko (id, cabang_id, kas_awal, waktu_buka, waktu_tutup, is_active)
			 VALUES ('sesi-kini', 'samarinda', 999999, '2026-09-10T01:00:00.000Z', NULL, 1)`
		),
		sesiDb.db.prepare(
			`INSERT INTO buku_kas (id, cabang_id, waktu, sumber, tipe, jenis, nominal, jumlah, transaction_id)
			 VALUES ('bk-agu', 'samarinda', '2026-08-01T15:00:00.000Z', 'catat', 'in', 'pendapatan_usaha', 1000, 1, 'tx-agu')`
		)
	]);
	const lama = await fetchReportDataSql(sesiDb.db, 'samarinda', '2026-08-01', '2026-08-31');
	assert.equal(lama.hasData, true);
	assert.equal(lama.serverReportData.sesiToko?.totalSesi, 1);
	assert.equal(lama.serverReportData.sesiToko?.sesiTerakhir?.kasAwal, 50000);
	assert.ok(
		String(lama.serverReportData.sesiToko?.sesiTerakhir?.waktuBuka || '').includes('2026-08-01')
	);
	// Rentang tanpa sesi: field diexclude, bukan sesi live.
	const kosong = await fetchReportDataSql(sesiDb.db, 'samarinda', '2026-09-01', '2026-09-09');
	assert.equal(kosong.serverReportData.sesiToko?.totalSesi, 0);
	assert.equal(kosong.serverReportData.sesiToko?.sesiTerakhir, undefined);
	// Rentang hari ini: sesi kini yang tampil.
	const kini = await fetchReportDataSql(sesiDb.db, 'samarinda', '2026-09-10', '2026-09-10');
	assert.equal(kini.serverReportData.sesiToko?.sesiTerakhir?.kasAwal, 999999);
	console.log('ai-report-tests: sesi periode historis passed');
} finally {
	await sesiDb.close();
}

// Gagal sumber merambat (bukan NO_DATA): tabel arsip hilang.
const broken = await createTestD1();
try {
	await broken.db.prepare(`DROP TABLE ringkasan_kas_arsip_harian`).run();
	await assert.rejects(fetchReportDataSql(broken.db, 'samarinda', '2026-09-09', '2026-09-12'));
	console.log('ai-report-tests: source error propagates passed');
} finally {
	await broken.close();
}

// Deduplikasi scan kanonik + isolasi join produk lintas cabang.
const dedupeDb = await createTestD1();
try {
	await dedupeDb.db.batch([
		dedupeDb.db.prepare(
			`INSERT INTO ringkasan_penjualan_harian (id, cabang_id, tanggal_penjualan, jumlah_transaksi, jumlah_item, penjualan_kotor, penjualan_tunai, penjualan_nontunai, total_hpp)
			 VALUES ('d-sum', 'samarinda', '2026-03-10', 1, 1, 20000, 20000, 0, 5000)`
		),
		dedupeDb.db.prepare(
			`INSERT INTO penjualan_produk_harian (id, cabang_id, tanggal_penjualan, produk_id, nama_produk, jumlah, penjualan_kotor, penjualan_tunai, penjualan_nontunai, jumlah_transaksi)
			 VALUES ('d-pp', 'samarinda', '2026-03-10', 'p-lokal', 'Jus Alpukat', 1, 20000, 20000, 0, 1)`
		),
		dedupeDb.db.prepare(
			`INSERT INTO buku_kas (id, cabang_id, waktu, sumber, tipe, jenis, nominal, jumlah, transaction_id)
			 VALUES ('d-bk', 'samarinda', '2026-03-10T02:00:00.000Z', 'catat', 'in', 'pendapatan_usaha', 10000, 1, 'd-tx')`
		),
		dedupeDb.db.prepare(
			`INSERT INTO ringkasan_kas_arsip_harian (id, cabang_id, archive_id, tanggal_wita, tipe, jenis, metode_bayar, jumlah_transaksi, total_nominal)
			 VALUES ('d-ar', 'samarinda', 'arc-d', '2026-02-01', 'in', 'pendapatan_usaha', 'tunai', 1, 5000)`
		),
		// Produk milik balikpapan dengan id yang dirujuk transaksi samarinda (nama_produk & nama_kustom kosong).
		dedupeDb.db.prepare(
			`INSERT INTO produk (id, cabang_id, nama, harga, is_active)
			 VALUES ('shared-prod-id', 'balikpapan', 'Produk Rahasia Balikpapan', 15000, 1)`
		),
		dedupeDb.db.prepare(
			`INSERT INTO transaksi_kasir (id, cabang_id, buku_kas_id, produk_id, nama_produk, nama_kustom, jumlah, nominal, snapshot_hpp, nominal_hpp)
			 VALUES ('d-tk', 'samarinda', 'd-bk', 'shared-prod-id', NULL, NULL, 1, 10000, '{"hpp_per_item":2000}', 2000)`
		)
	]);

	const preparedSqls: string[] = [];
	const boundFirstArgs: unknown[] = [];
	const spyDb = {
		prepare(sql: string) {
			preparedSqls.push(sql);
			const stmt = dedupeDb.db.prepare(sql);
			return {
				bind(...args: unknown[]) {
					if (args.length > 0) boundFirstArgs.push(args[0]);
					return stmt.bind(...args);
				},
				first: (...args: unknown[]) => (stmt.first as (...a: unknown[]) => unknown)(...args),
				all: () => stmt.all(),
				run: () => stmt.run()
			};
		},
		batch: (stmts: unknown[]) => dedupeDb.db.batch(stmts as never)
	} as unknown as D1Database;

	// Rentang mulai 1 Jan dalam 1 tahun: setiap tabel kanonik hanya di-scan 1x.
	const res = await fetchReportDataSql(spyDb, 'SAMARINDA', '2026-01-01', '2026-12-31');
	assert.equal(res.hasData, true);
	assert.equal(res.serverReportData.summary?.pendapatan, 35000);

	// Semua binding cabang yang dikirim ke SQL harus sudah dinormalisasi ('samarinda', bukan 'SAMARINDA').
	assert.ok(boundFirstArgs.length > 0);
	for (const arg of boundFirstArgs) {
		assert.equal(arg, 'samarinda', `expected normalized branchId, got ${String(arg)}`);
	}

	const countSql = (re: RegExp) => preparedSqls.filter((s) => re.test(s)).length;
	assert.equal(
		countSql(/\bFROM\s+ringkasan_penjualan_harian\b/i),
		1,
		'ringkasan_penjualan_harian harus di-scan tepat 1x'
	);
	assert.equal(
		countSql(/\bFROM\s+penjualan_produk_harian\b/i),
		1,
		'penjualan_produk_harian harus di-scan tepat 1x'
	);
	assert.equal(
		countSql(/\bFROM\s+ringkasan_kas_arsip_harian\b/i),
		1,
		'ringkasan_kas_arsip_harian harus di-scan tepat 1x'
	);
	const manualSql = preparedSqls.filter((sql) => /coalesce\(sumber, ''\) <> 'pos'/i.test(sql));
	assert.equal(manualSql.length, 1, 'scan manual buku_kas kanonik harus tepat 1x');
	const plan = await dedupeDb.db
		.prepare(`EXPLAIN QUERY PLAN ${manualSql[0]}`)
		.bind('samarinda', '2026-01-01', '2026-12-31')
		.all<{ detail: string }>();
	assert.ok(plan.results.some((row) => row.detail.includes('idx_buku_kas_manual_wita')));

	// Isolasi join produk lintas cabang: nama produk balikpapan tidak boleh bocor ke marginProduk samarinda.
	const marginNames = (res.serverReportData.marginProduk ?? []).map((m) => m.nama);
	assert.ok(
		!marginNames.includes('Produk Rahasia Balikpapan'),
		'LEFT JOIN produk wajib terisolasi cabang_id'
	);
	assert.deepEqual(marginNames, ['Produk']);
	console.log('ai-report-tests: query deduplication + cross-branch join isolation passed');
} finally {
	await dedupeDb.close();
}
