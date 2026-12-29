import { decodeDecimalNumber } from '../src/lib/utils/currency.ts';
import { decodeReceiptSnapshot } from '../src/lib/utils/receiptSnapshot.ts';
import {
	identifier,
	record,
	safeInteger,
	validAddOns,
	validateBukuKasBusiness,
	validateTransaksiKasirBusiness
} from './restore-archive-validators.mjs';

/** @typedef {Record<string, unknown>} Row */
/** @typedef {{meta: {schema_version?: number, archive_id?: string, id?: string, branch?: string, counts?: {buku_kas: number, transaksi_kasir: number}}, buku_kas: Row[], transaksi_kasir?: Row[]}} Archive */

/**
 * Kontrak versi snapshot arsip. Writer kanonik
 * (src/lib/server/archive/archiveSnapshot.ts ARCHIVE_SCHEMA_VERSION) hanya emit
 * versi terbaru. Decoder menerima 1-4; versi lebih baru DITOLAK sebelum
 * apply agar field baru (preparation/provenance/nomor/struk) tak hilang
 * diam-diam. Decoder era v3 (daftar [1, 2, 3]) menolak v4 lewat gerbang sama.
 */
export const SUPPORTED_ARCHIVE_VERSIONS = [1, 2, 3, 4];

/**
 * Peta field per versi: required harus ada; defaulted diisi seperti
 * fieldValue() bila arsip lama tak punya (tanpa mengarang histori).
 * Daftar kolom kanonik = BK_FIELDS/TK_FIELDS di restore-archive-lib.mjs; exporter
 * (ARCHIVE_*_FIELDS di src/lib/server/archive/archiveSnapshot.ts) disamakan via tes.
 */
export const ARCHIVE_VERSION_CONTRACT = {
	1: {
		note: 'Legacy: kolom bisnis inti; preparation/nomor/policy/receipt default.',
		required: ['id'],
		defaulted: ['preparation_state', 'preparation_revision', 'nomor_harian', 'tanggal_nomor']
	},
	2: {
		note: 'Nomor harian + preparation + policy + receipt snapshot.',
		required: ['id'],
		defaulted: ['preparation_revision', 'total_tambahan', 'nominal_hpp']
	},
	3: {
		note: 'Semua field bisnis/stok/pesanan eksplisit.',
		required: ['id'],
		defaulted: ['preparation_revision', 'total_tambahan', 'nominal_hpp']
	},
	4: {
		note: 'Versi kanonik penuh: v3 + preparation_started_at (status Diproses). v1-v3 dibaca null.',
		required: ['id'],
		defaulted: ['preparation_revision', 'total_tambahan', 'nominal_hpp']
	}
};

/** @param {Row} row @param {import('../src/lib/utils/receiptSnapshot.ts').ReceiptSnapshotItem} item @param {Row[] | null} addons */
function matchesReceiptLine(row, item, addons) {
	return (
		Number(row.jumlah) === item.jumlah &&
		Number(row.nominal) === item.nominal &&
		(row.harga == null || Number(row.harga) === item.harga) &&
		(row.harga_dasar == null || Number(row.harga_dasar) === item.harga_dasar) &&
		(row.total_tambahan == null || Number(row.total_tambahan) === item.total_tambahan) &&
		(row.produk_id == null ||
			item.product_id == null ||
			String(row.produk_id) === item.product_id) &&
		(row.nama_produk == null || row.nama_produk === item.nama) &&
		(addons === null ||
			matchOneToOne(
				addons,
				item.tambahan,
				(left, right) =>
					left.nama === right.nama &&
					Number(left.harga) === right.harga &&
					(left.id == null || right.id == null || left.id === right.id)
			)) &&
		['gula', 'es', 'catatan'].every(
			(field) =>
				row[field] == null || row[field] === item[/** @type {'gula' | 'es' | 'catatan'} */ (field)]
		)
	);
}

/** One-to-one matching, including ambiguous legacy NULLs, without recursion or an n² adjacency allocation.
 * @template L,R @param {L[]} rows @param {R[]} items @param {(left: L, right: R) => boolean} matches */
function matchOneToOne(rows, items, matches) {
	if (rows.length !== items.length) return false;
	const owners = Array.from(items, () => -1);
	const assigned = Array.from(rows, () => -1);
	for (let origin = 0; origin < rows.length; origin++) {
		const queue = [origin];
		const seenRows = new Set(queue);
		/** @type {Set<number>} */ const seenItems = new Set();
		/** @type {Map<number, number>} */ const parent = new Map();
		let found = false;
		for (let cursor = 0; cursor < queue.length && !found; cursor++) {
			let rowIndex = queue[cursor];
			for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
				if (seenItems.has(itemIndex) || !matches(rows[rowIndex], items[itemIndex])) continue;
				seenItems.add(itemIndex);
				const owner = owners[itemIndex];
				if (owner < 0) {
					// Reassign the augmenting path so unknown legacy fields cannot steal a unique known match.
					while (true) {
						const previousItem = assigned[rowIndex];
						owners[itemIndex] = rowIndex;
						assigned[rowIndex] = itemIndex;
						if (rowIndex === origin) break;
						itemIndex = previousItem;
						const previousRow = parent.get(rowIndex);
						if (previousRow === undefined) throw new Error('matching path');
						rowIndex = previousRow;
					}
					found = true;
					break;
				}
				if (!seenRows.has(owner)) {
					seenRows.add(owner);
					parent.set(owner, rowIndex);
					queue.push(owner);
				}
			}
		}
		if (!found) return false;
	}
	return true;
}

/** @param {Row[]} rows @param {import('../src/lib/utils/receiptSnapshot.ts').ReceiptSnapshotItem[]} items */
function receiptLinesMatch(rows, items) {
	const prepared = rows.map((row) => {
		/** @type {Row[] | null} */ let addons = null;
		if (row.snapshot_tambahan != null) {
			const value = JSON.parse(String(row.snapshot_tambahan));
			if (!validAddOns(value)) throw new Error('addon shape');
			addons = value;
		}
		return { row, addons };
	});
	return matchOneToOne(prepared, items, (left, right) =>
		matchesReceiptLine(left.row, right, left.addons)
	);
}

/** Shared full-set invariants for JSON restore and SQL drill. @param {Row[]} headers @param {Row[]} details */
export function validateRestoreRelationships(headers, details) {
	/** @type {string[]} */ const errors = [];
	/** @type {Map<string, Row[]>} */ const byHeader = new Map();
	for (const detail of details) {
		const key = String(detail.buku_kas_id);
		const group = byHeader.get(key) ?? [];
		group.push(detail);
		byHeader.set(key, group);
	}
	for (const header of headers) {
		const group = byHeader.get(String(header.id)) ?? [];
		if (!group.length) {
			// Explicitly unknown legacy POS headers may lack details/quantity/receipt; do not invent them.
			if (header.sumber === 'pos' && (header.receipt_snapshot != null || header.jumlah != null))
				errors.push(`Detail POS row ${header.id} tidak cocok: detail transaksi hilang`);
			continue;
		}
		if (
			!safeInteger(header.nominal) ||
			!group.every((row) => safeInteger(row.nominal) && safeInteger(row.jumlah, 1))
		)
			continue;
		const amount = group.reduce((sum, row) => sum + BigInt(Number(row.nominal)), 0n);
		const quantity = group.reduce((sum, row) => sum + BigInt(Number(row.jumlah)), 0n);
		if (amount !== BigInt(Number(header.nominal)))
			errors.push(`Nominal header/detail row ${header.id} tidak cocok`);
		if (
			header.jumlah != null &&
			safeInteger(header.jumlah) &&
			quantity !== BigInt(Number(header.jumlah))
		)
			errors.push(`Jumlah header/detail row ${header.id} tidak cocok`);
		for (const row of group)
			if (
				header.transaction_id != null &&
				row.transaction_id != null &&
				header.transaction_id !== row.transaction_id
			)
				errors.push(`Identitas transaksi header/detail row ${header.id} tidak cocok`);
		if (header.receipt_snapshot == null) continue;
		try {
			const receipt = decodeReceiptSnapshot(header.receipt_snapshot);
			if (!receipt) continue;
			if (!receiptLinesMatch(group, receipt.items)) throw new Error('receipt detail multiset');
		} catch {
			errors.push(`Snapshot struk/detail row ${header.id} tidak cocok`);
		}
	}
	return errors;
}

/** @param {Archive} archive */
export function validateArchive(archive) {
	/** @type {string[]} */
	const errors = [];
	if (
		!archive ||
		typeof archive !== 'object' ||
		!record(archive.meta) ||
		!Array.isArray(archive.buku_kas)
	) {
		return {
			ok: false,
			errors: ['Missing meta / buku_kas'],
			branch: '',
			buku_kas: [],
			transaksi_kasir: []
		};
	}
	const branch = archive.meta.branch || '';
	if (!['samarinda', 'balikpapan', 'berau'].includes(branch))
		errors.push('Cabang arsip tidak valid');
	const version = decodeDecimalNumber(
		archive.meta.schema_version === undefined ? 1 : archive.meta.schema_version
	);
	if (version === null || !SUPPORTED_ARCHIVE_VERSIONS.includes(version))
		errors.push('Versi arsip tidak didukung');
	if (
		!identifier(archive.meta.archive_id || archive.meta.id) ||
		(archive.meta.archive_id != null && !identifier(archive.meta.archive_id)) ||
		(archive.meta.id != null && !identifier(archive.meta.id))
	)
		errors.push('Identitas arsip wajib dan valid');
	const buku_kas = archive.buku_kas;
	const transaksi_kasir = archive.transaksi_kasir ?? [];
	if (!Array.isArray(transaksi_kasir))
		return {
			ok: false,
			errors: ['transaksi_kasir harus array'],
			branch,
			buku_kas,
			transaksi_kasir: []
		};
	if (version !== null && version >= 3 && archive.meta.counts == null)
		errors.push(`Counts arsip v${version} wajib lengkap`);
	if (
		archive.meta.counts != null &&
		(!record(archive.meta.counts) ||
			archive.meta.counts.buku_kas !== buku_kas.length ||
			archive.meta.counts.transaksi_kasir !== transaksi_kasir.length)
	)
		errors.push('Counts arsip tidak cocok');
	const ids = new Set();
	const dailyNumbers = new Set();
	for (const row of buku_kas) {
		if (!row || !identifier(row.id) || ids.has(String(row.id))) {
			errors.push('ID buku kas invalid/duplikat');
			continue;
		}
		ids.add(String(row.id));
		if (row.cabang_id != null && row.cabang_id !== branch)
			errors.push(`Cabang row ${row.id} berbeda`);
		errors.push(...validateBukuKasBusiness(row));
		const dailyNumber = row.nomor_harian ?? null;
		const dailyDate = row.tanggal_nomor ?? null;
		if ((dailyNumber === null) !== (dailyDate === null))
			errors.push(`Pasangan nomor harian row ${row.id} tidak lengkap`);
		const parsedNumber = decodeDecimalNumber(dailyNumber);
		const validNumber =
			parsedNumber !== null && Number.isSafeInteger(parsedNumber) && parsedNumber > 0;
		if (dailyNumber !== null && !validNumber) errors.push(`Nomor harian row ${row.id} tidak valid`);
		const parsedDate =
			typeof dailyDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dailyDate)
				? new Date(`${dailyDate}T00:00:00.000Z`)
				: null;
		const validDate =
			parsedDate !== null &&
			Number.isFinite(parsedDate.getTime()) &&
			parsedDate.toISOString().slice(0, 10) === dailyDate;
		if (dailyDate !== null && !validDate) errors.push(`Tanggal nomor row ${row.id} tidak valid`);
		if (dailyNumber !== null && row.sumber !== 'pos')
			errors.push(`Nomor harian row ${row.id} hanya untuk POS`);
		if (validNumber && validDate) {
			const tuple = `${branch}/${dailyDate}/${parsedNumber}`;
			if (dailyNumbers.has(tuple)) errors.push(`Nomor harian duplikat dalam arsip: ${tuple}`);
			dailyNumbers.add(tuple);
		}
		const policyMode = row.stock_policy_mode ?? null;
		const policyRevision = row.stock_policy_revision ?? null;
		if (
			policyMode !== null &&
			(typeof policyMode !== 'string' || !['tracked', 'ignored'].includes(policyMode))
		)
			errors.push(`Mode policy row ${row.id} tidak valid`);
		if (policyRevision !== null && !safeInteger(policyRevision))
			errors.push(`Revision policy row ${row.id} tidak valid`);
		if ((policyMode === null) !== (policyRevision === null))
			errors.push(`Pasangan policy row ${row.id} tidak lengkap`);
		if (
			row.stock_replay_disposition != null &&
			(typeof row.stock_replay_disposition !== 'string' ||
				![
					'normal',
					'stale_to_ignored',
					'owner_approved_current',
					'owner_approved_after_recount'
				].includes(row.stock_replay_disposition))
		)
			errors.push(`Disposisi replay row ${row.id} tidak valid`);
		const prepState = row.preparation_state ?? null;
		const prepRevision = row.preparation_revision ?? null;
		const prepAt = row.preparation_completed_at ?? null;
		const prepBy = row.preparation_completed_by ?? null;
		if (prepState !== null && !['pending', 'done'].includes(String(prepState)))
			errors.push(`Status persiapan row ${row.id} tidak valid`);
		if (prepRevision !== null && !safeInteger(prepRevision))
			errors.push(`Revision persiapan row ${row.id} tidak valid`);
		const isLegacyPrep = prepState === null && prepAt === null && prepBy === null;
		const isPendingPrep = prepState === 'pending' && prepAt === null && prepBy === null;
		const isDonePrep = prepState === 'done' && prepAt !== null && prepBy !== null;
		if (!(isLegacyPrep || isPendingPrep || isDonePrep))
			errors.push(`Pasangan persiapan row ${row.id} tidak lengkap`);
	}
	const detailIds = new Set();
	for (const row of transaksi_kasir) {
		if (!row || !identifier(row.id) || detailIds.has(String(row.id))) {
			errors.push('ID detail invalid/duplikat');
			continue;
		}
		detailIds.add(String(row.id));
		if (!ids.has(String(row.buku_kas_id))) errors.push(`Orphan detail ${row.id}`);
		if (row.cabang_id != null && row.cabang_id !== branch)
			errors.push(`Cabang detail ${row.id} berbeda`);
		errors.push(...validateTransaksiKasirBusiness(row));
	}
	errors.push(
		...validateRestoreRelationships(
			buku_kas.filter((row) => record(row) && identifier(row.id)),
			transaksi_kasir.filter((row) => record(row) && identifier(row.id))
		)
	);
	return { ok: errors.length === 0, errors, branch, buku_kas, transaksi_kasir };
}
