import assert from 'node:assert/strict';
import { computeMetrics, oversizedScripts } from '../../scripts/quality-baseline.mjs';

/**
 * Guard maintainability. Batas di bawah adalah ratchet: angka saat ini, bukan target
 * longgar. Menaikkan batas wajib disertai alasan di pesan commit.
 */
const metrics = computeMetrics();

// Tanpa `any` eksplisit.
assert.equal(
	metrics.anyCount,
	0,
	`explicit any ditemukan (${metrics.anyCount}); pakai tipe yang tepat`
);

// Tanpa catch kosong; jalur best-effort wajib menulis alasan di dalam catch.
assert.equal(metrics.emptyCatch, 0, `empty catch ditemukan (${metrics.emptyCatch})`);

// Route tidak boleh import DB langsung; SQL milik service/use case via BranchContext.
const ALLOWED_ROUTE_DB_IMPORTS: string[] = [];
assert.deepEqual(metrics.routeDbImportFiles, ALLOWED_ROUTE_DB_IMPORTS);

assert.deepEqual(
	metrics.serviceRouteHelperImports,
	[],
	'Service tidak boleh import helper boundary HTTP'
);

// File terbesar tidak boleh melewati batas; pecah modul sebelum menambahkannya.
const fileLimit = 500;
assert.deepEqual(oversizedScripts(fileLimit), [], 'Pecah skrip dan pengujian di atas 500 baris');
const maxFile = metrics.topFiles[0];
assert.ok(
	maxFile.lines <= fileLimit,
	`hotspot ${maxFile.file} (${maxFile.lines} baris) melebihi cap ${fileLimit} — pecah dulu`
);

const maxProdFile = metrics.topProdFiles[0];
assert.ok(
	maxProdFile.lines <= fileLimit,
	`hotspot produksi ${maxProdFile.file} (${maxProdFile.lines} baris) melebihi cap ${fileLimit} — pecah dulu`
);

console.log(
	`maintainability-guard-tests: ${metrics.srcFiles} file, any=${metrics.anyCount}, emptyCatch=${metrics.emptyCatch}, routeDb=${metrics.routeDbImportCount}, max=${maxFile.file}:${maxFile.lines}, maxProd=${maxProdFile.file}:${maxProdFile.lines}`
);
process.exit(0);
