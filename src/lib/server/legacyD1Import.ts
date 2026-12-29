import { normalizeMoney } from '../utils/money.ts';
import { classifyLegacyHeaders, type LegacyHeader } from './legacyMigrationPreflight.ts';
import type { LegacySnapshot } from './legacyMigrationSnapshot.ts';
import type { D1Statement, Row } from './legacyD1Client.ts';
export {
	type SqlParam,
	type D1Statement,
	type D1ResultSet,
	type D1RestClient,
	createD1RestClient
} from './legacyD1Client.ts';

export type LegacyBranch = 'samarinda' | 'berau';
export interface TargetDetailRow {
	buku_kas_id: string;
	produk_id: string | null;
	nama_kustom: string | null;
	jumlah: number;
	nominal: number;
}
export interface TransactionImportPlan {
	headerId: string;
	transactionId: string;
	date: string;
	paymentMethod: 'tunai' | 'non-tunai';
	amount: number;
	itemCount: number;
	statements: D1Statement[];
}
export interface DailyImportDelta {
	tanggal_penjualan: string;
	jumlah_transaksi: number;
	jumlah_item: number;
	penjualan_kotor: number;
	penjualan_tunai: number;
	penjualan_nontunai: number;
}

function requireText(value: unknown, label: string): string {
	if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} tidak valid`);
	if (value.includes('\0')) throw new Error(`${label} mengandung byte NUL`);
	return value;
}

function optionalText(value: unknown, label: string): string | null {
	return value == null ? null : requireText(value, label);
}

function requireMoney(value: unknown, label: string): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
		throw new Error(`${label} tidak valid`);
	}
	return normalizeMoney(value);
}

function witaDay(value: unknown): string {
	const iso = requireText(value, 'waktu');
	if (!/(Z|[+-]\d\d:\d\d)$/.test(iso)) throw new Error('Zona waktu wajib');
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) throw new Error('Format waktu tidak valid');
	return new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
}

function detailSignature(rows: TargetDetailRow[]): string[] {
	return rows
		.map((r) => `${r.produk_id ?? ''}|${r.nama_kustom ?? ''}|${r.jumlah}|${r.nominal}`)
		.sort();
}

/**
 * Filter out headers already present in target D1 (e.g. Samarinda's 6 existing headers) only after
 * verifying zero conflicts, zero out-of-window rows, and exact item-level parity for matched rows.
 */
export function filterLegacySnapshotAgainstTarget(
	snapshot: LegacySnapshot,
	targetHeaders: LegacyHeader[],
	targetDetails: TargetDetailRow[],
	options: {
		start?: string;
		end?: string;
		expectedMatched?: number;
	} = {}
): {
	candidateSnapshot: LegacySnapshot;
	excludedHeaderIds: string[];
	summary: {
		sourceHeaders: number;
		sourceDetails: number;
		matched: number;
		unmatched: number;
		excludedDetails: number;
		candidateDetails: number;
	};
} {
	const period = { start: options.start ?? '2026-11-14', end: options.end ?? '2026-12-05' };
	const sourceHeaders: LegacyHeader[] = snapshot.headers.map((row) => ({
		id: requireText(row.id, 'header.id'),
		transactionId: optionalText(row.transaction_id, 'header.transaction_id'),
		amount: requireMoney(row.amount, 'header.amount'),
		time: requireText(row.waktu, 'header.waktu')
	}));
	const classification = classifyLegacyHeaders(sourceHeaders, targetHeaders, period);
	if (classification.conflicts > 0) {
		throw new Error(`Ditemukan ${classification.conflicts} konflik header terhadap D1`);
	}
	if (classification.excluded > 0) {
		throw new Error(`Ditemukan ${classification.excluded} header di luar periode impor`);
	}
	if (options.expectedMatched !== undefined && classification.matched !== options.expectedMatched) {
		throw new Error(
			`Jumlah header cocok di D1 berbeda (${classification.matched} vs diharapkan ${options.expectedMatched})`
		);
	}
	const targetById = new Map(targetHeaders.map((h) => [h.id, h]));
	const targetDetailsByHeader = new Map<string, TargetDetailRow[]>();
	for (const detail of targetDetails) {
		const group = targetDetailsByHeader.get(detail.buku_kas_id) ?? [];
		group.push(detail);
		targetDetailsByHeader.set(detail.buku_kas_id, group);
	}
	const sourceDetailsByHeader = new Map<string, Row[]>();
	for (const detail of snapshot.details) {
		const headerId = requireText(detail.buku_kas_id, 'detail.buku_kas_id');
		const group = sourceDetailsByHeader.get(headerId) ?? [];
		group.push(detail);
		sourceDetailsByHeader.set(headerId, group);
	}
	const excludedIds = new Set<string>();
	for (const header of sourceHeaders) {
		if (!targetById.has(header.id)) continue;
		const srcItems = (sourceDetailsByHeader.get(header.id) ?? []).map((row) => ({
			buku_kas_id: header.id,
			produk_id: optionalText(row.produk_id, 'detail.produk_id'),
			nama_kustom: optionalText(row.custom_name, 'detail.custom_name'),
			jumlah: requireMoney(row.qty, 'detail.qty'),
			nominal: requireMoney(row.amount, 'detail.amount')
		}));
		const dstItems = targetDetailsByHeader.get(header.id) ?? [];
		const srcSig = detailSignature(srcItems);
		const dstSig = detailSignature(dstItems);
		if (srcSig.length !== dstSig.length || !srcSig.every((v, i) => v === dstSig[i])) {
			throw new Error(`Detail header cocok di D1 tidak identik: ${header.id}`);
		}
		excludedIds.add(header.id);
	}
	if (excludedIds.size !== classification.matched) {
		throw new Error('Jumlah pengecualian header tidak konsisten dengan klasifikasi');
	}
	const candidateHeaders = snapshot.headers.filter(
		(h) => !excludedIds.has(requireText(h.id, 'header.id'))
	);
	const candidateDetails = snapshot.details.filter(
		(d) => !excludedIds.has(requireText(d.buku_kas_id, 'detail.buku_kas_id'))
	);
	const neededSessions = new Set(
		candidateHeaders
			.map((h) => optionalText(h.id_sesi_toko, 'header.id_sesi_toko'))
			.filter((v): v is string => v !== null)
	);
	const neededProducts = new Set(
		candidateDetails
			.map((d) => optionalText(d.produk_id, 'detail.produk_id'))
			.filter((v): v is string => v !== null)
	);
	const candidateSessions = snapshot.sessions.filter((s) =>
		neededSessions.has(requireText(s.id, 'session.id'))
	);
	const candidateProducts = snapshot.products.filter((p) =>
		neededProducts.has(requireText(p.id, 'product.id'))
	);
	return {
		candidateSnapshot: {
			headers: candidateHeaders,
			details: candidateDetails,
			sessions: candidateSessions,
			products: candidateProducts,
			orphanDetails: snapshot.orphanDetails
		},
		excludedHeaderIds: [...excludedIds].sort(),
		summary: {
			sourceHeaders: snapshot.headers.length,
			sourceDetails: snapshot.details.length,
			matched: classification.matched,
			unmatched: classification.unmatched,
			excludedDetails: snapshot.details.length - candidateDetails.length,
			candidateDetails: candidateDetails.length
		}
	};
}

/** Build parameterized atomic statements per transaction + exact per-day/payment delta. */
export function buildLegacyTransactionPlans(
	snapshot: LegacySnapshot,
	branch: LegacyBranch
): {
	plans: TransactionImportPlan[];
	dailyDelta: DailyImportDelta[];
	totals: {
		headers: number;
		items: number;
		totalQty: number;
		amount: number;
		cashAmount: number;
		nonCashAmount: number;
	};
} {
	if (branch !== 'samarinda' && branch !== 'berau') {
		throw new Error('Impor historis hanya diizinkan untuk samarinda atau berau');
	}
	const products = new Map(
		snapshot.products.map((p) => [
			requireText(p.id, 'product.id'),
			requireText(p.name, 'product.name')
		])
	);
	const sessions = new Map(snapshot.sessions.map((s) => [requireText(s.id, 'session.id'), s]));
	const detailsByHeader = new Map<string, Row[]>();
	for (const detail of snapshot.details) {
		const headerId = requireText(detail.buku_kas_id, 'detail.buku_kas_id');
		const group = detailsByHeader.get(headerId) ?? [];
		group.push(detail);
		detailsByHeader.set(headerId, group);
	}

	const plans: TransactionImportPlan[] = [];
	const dailyMap = new Map<string, DailyImportDelta>();
	let totalItems = 0;
	let totalQty = 0;
	let totalAmount = 0;
	let cashAmount = 0;
	let nonCashAmount = 0;

	for (const h of snapshot.headers) {
		const id = requireText(h.id, 'header.id');
		const tx = requireText(h.transaction_id, 'header.transaction_id');
		const waktu = requireText(h.waktu, 'header.waktu');
		const createdAt = requireText(h.created_at, 'header.created_at');
		const date = witaDay(waktu);
		const amount = requireMoney(h.amount, 'header.amount');
		const payment = requireText(h.payment_method, 'header.payment_method');
		if (
			date < '2026-11-14' ||
			date > '2026-12-05' ||
			h.sumber !== 'pos' ||
			h.tipe !== 'in' ||
			h.jenis !== 'pendapatan_usaha' ||
			(payment !== 'tunai' && payment !== 'non-tunai')
		) {
			throw new Error(`Transaksi di luar kontrak impor: ${id}`);
		}
		const lines = detailsByHeader.get(id);
		if (
			!lines?.length ||
			lines.reduce((sum, item) => sum + BigInt(requireMoney(item.amount, 'detail.amount')), 0n) !==
				BigInt(amount)
		) {
			throw new Error(`Subtotal detail berbeda dengan header: ${id}`);
		}
		const statements: D1Statement[] = [];
		// Fail closed if a sale with the same id or transaction_id already exists in buku_kas or pos_impor_supabase.
		statements.push({
			sql: 'INSERT INTO pos_impor_supabase(cabang_id,buku_kas_id,transaction_id) SELECT ?,?,CASE WHEN EXISTS(SELECT 1 FROM buku_kas WHERE cabang_id=? AND transaction_id=?) THEN NULL ELSE ? END',
			params: [branch, id, branch, tx, tx]
		});
		const sid = optionalText(h.id_sesi_toko, 'header.id_sesi_toko');
		if (sid) {
			const s = sessions.get(sid);
			if (!s) throw new Error(`Sesi tidak ditemukan: ${sid}`);
			statements.push({
				sql: 'INSERT INTO sesi_toko(id,cabang_id,kas_awal,waktu_buka,waktu_tutup,is_active) VALUES(?,?,?,?,?,0) ON CONFLICT(id) DO UPDATE SET kas_awal=NULL WHERE cabang_id<>excluded.cabang_id OR kas_awal<>excluded.kas_awal OR waktu_buka<>excluded.waktu_buka OR waktu_tutup IS NOT excluded.waktu_tutup OR is_active IS NOT 0',
				params: [
					sid,
					branch,
					requireMoney(s.opening_cash, 'session.opening_cash'),
					requireText(s.opening_time, 'session.opening_time'),
					optionalText(s.closing_time, 'session.closing_time')
				]
			});
		}
		statements.push({
			sql: 'INSERT INTO buku_kas(id,cabang_id,waktu,sumber,tipe,jenis,nominal,jumlah,deskripsi,nama_pelanggan,metode_bayar,transaction_id,id_sesi_toko,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
			params: [
				id,
				branch,
				waktu,
				'pos',
				'in',
				'pendapatan_usaha',
				amount,
				h.qty == null ? null : requireMoney(h.qty, 'header.qty'),
				optionalText(h.description, 'header.description'),
				optionalText(h.customer_name, 'header.customer_name'),
				payment,
				tx,
				sid,
				createdAt
			]
		});

		let txQty = 0;
		const productKeys = new Set<string>();
		for (const item of lines) {
			const itemId = requireText(item.id, 'detail.id');
			const pid = optionalText(item.produk_id, 'detail.produk_id');
			const custom = optionalText(item.custom_name, 'detail.custom_name');
			const name = custom ?? (pid ? products.get(pid) : null);
			const n = requireMoney(item.qty, 'detail.qty');
			const gross = requireMoney(item.amount, 'detail.amount');
			const itemCreated = requireText(item.created_at, 'detail.created_at');
			if (!name || n < 1 || item.transaction_id !== tx || witaDay(itemCreated) !== date) {
				throw new Error(`Detail tidak dapat direkonsiliasi: ${itemId}`);
			}
			const key = pid ?? `custom:${name}`;
			statements.push({
				sql: 'INSERT INTO transaksi_kasir(id,cabang_id,buku_kas_id,produk_id,nama_kustom,jumlah,nominal,harga,nama_produk,transaction_id,created_at,nominal_hpp) VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)',
				params: [
					itemId,
					branch,
					id,
					pid,
					custom,
					n,
					gross,
					item.price == null ? null : requireMoney(item.price, 'detail.price'),
					name,
					tx,
					itemCreated
				]
			});
			statements.push({
				sql: 'INSERT INTO penjualan_produk_harian(id,cabang_id,tanggal_penjualan,produk_id,nama_produk,jumlah,penjualan_kotor,penjualan_tunai,penjualan_nontunai,jumlah_transaksi) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(cabang_id,tanggal_penjualan,produk_id) DO UPDATE SET jumlah=jumlah+excluded.jumlah,penjualan_kotor=penjualan_kotor+excluded.penjualan_kotor,penjualan_tunai=penjualan_tunai+excluded.penjualan_tunai,penjualan_nontunai=penjualan_nontunai+excluded.penjualan_nontunai,jumlah_transaksi=jumlah_transaksi+excluded.jumlah_transaksi',
				params: [
					`${branch}:${date}:${key}`,
					branch,
					date,
					key,
					name,
					n,
					gross,
					payment === 'tunai' ? gross : 0,
					payment === 'tunai' ? 0 : gross,
					productKeys.has(key) ? 0 : 1
				]
			});
			productKeys.add(key);
			txQty += n;
		}
		statements.push({
			sql: 'INSERT INTO ringkasan_penjualan_harian(id,cabang_id,tanggal_penjualan,jumlah_transaksi,jumlah_item,penjualan_kotor,penjualan_tunai,penjualan_nontunai) VALUES(?,?,?,1,?,?,?,?) ON CONFLICT(cabang_id,tanggal_penjualan) DO UPDATE SET jumlah_transaksi=jumlah_transaksi+1,jumlah_item=jumlah_item+excluded.jumlah_item,penjualan_kotor=penjualan_kotor+excluded.penjualan_kotor,penjualan_tunai=penjualan_tunai+excluded.penjualan_tunai,penjualan_nontunai=penjualan_nontunai+excluded.penjualan_nontunai',
			params: [
				`${branch}:${date}`,
				branch,
				date,
				txQty,
				amount,
				payment === 'tunai' ? amount : 0,
				payment === 'tunai' ? 0 : amount
			]
		});
		plans.push({
			headerId: id,
			transactionId: tx,
			date,
			paymentMethod: payment,
			amount,
			itemCount: lines.length,
			statements
		});
		const dayRow = dailyMap.get(date) ?? {
			tanggal_penjualan: date,
			jumlah_transaksi: 0,
			jumlah_item: 0,
			penjualan_kotor: 0,
			penjualan_tunai: 0,
			penjualan_nontunai: 0
		};
		dayRow.jumlah_transaksi += 1;
		dayRow.jumlah_item += txQty;
		dayRow.penjualan_kotor += amount;
		if (payment === 'tunai') {
			dayRow.penjualan_tunai += amount;
			cashAmount += amount;
		} else {
			dayRow.penjualan_nontunai += amount;
			nonCashAmount += amount;
		}
		dailyMap.set(date, dayRow);
		totalItems += lines.length;
		totalQty += txQty;
		totalAmount += amount;
	}
	if (totalItems !== snapshot.details.length) {
		throw new Error('Jumlah detail terproses tidak sama dengan snapshot');
	}
	const dailyDelta = [...dailyMap.values()].sort((a, b) =>
		a.tanggal_penjualan.localeCompare(b.tanggal_penjualan)
	);
	return {
		plans,
		dailyDelta,
		totals: {
			headers: plans.length,
			items: totalItems,
			totalQty,
			amount: totalAmount,
			cashAmount,
			nonCashAmount
		}
	};
}

export { chunkLegacyTransactionPlans, applyLegacyImportChunks } from './legacyD1Chunks.ts';
