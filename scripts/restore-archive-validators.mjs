import { decodeDecimalNumber } from '../src/lib/utils/currency.ts';
import { decodeReceiptSnapshot } from '../src/lib/utils/receiptSnapshot.ts';

/** @typedef {Record<string, unknown>} Row */

/** @param {unknown} value */
export function isFiniteNumber(value) {
	return decodeDecimalNumber(value) !== null;
}

/** @param {unknown} value @param {number} minimum */
export function safeInteger(value, minimum = 0) {
	const number = decodeDecimalNumber(value);
	return number !== null && Number.isSafeInteger(number) && number >= minimum;
}

/** @param {unknown} value */
export function identifier(value) {
	return (
		(typeof value === 'string' && value.trim() !== '') ||
		(typeof value === 'number' && safeInteger(value, 1))
	);
}

/** @param {unknown} value */
export function validTimestamp(value) {
	if (
		typeof value !== 'string' ||
		!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(
			value
		)
	)
		return false;
	const day = value.slice(0, 10);
	const date = new Date(`${day}T00:00:00.000Z`);
	return (
		Number.isFinite(date.getTime()) &&
		date.toISOString().slice(0, 10) === day &&
		Number.isFinite(Date.parse(value)) &&
		(value.length === 10 || Number(value.slice(11, 13)) < 24)
	);
}

/** @param {Row} row @param {string[]} fields @param {string[]} errors */
function validateText(row, fields, errors) {
	for (const field of fields)
		if (row[field] != null && typeof row[field] !== 'string')
			errors.push(`Nilai ${field} row ${row.id} tidak valid`);
}

/** @param {Row} row @param {string[]} errors */
function validateDates(row, errors) {
	for (const field of [
		'created_at',
		'updated_at',
		'preparation_started_at',
		'preparation_completed_at'
	])
		if (row[field] != null && !validTimestamp(row[field]))
			errors.push(`Tanggal ${field} row ${row.id} tidak valid`);
}

/** Compare only persisted fields; never recalculate from the current catalog. @param {Row} row @param {string[]} errors */
function validateLineAmounts(row, errors) {
	if (
		safeInteger(row.harga) &&
		safeInteger(row.jumlah, 1) &&
		safeInteger(row.nominal) &&
		BigInt(Number(row.harga)) * BigInt(Number(row.jumlah)) !== BigInt(Number(row.nominal))
	)
		errors.push(`Subtotal detail ${row.id ?? ''} tidak cocok dengan harga/jumlah`);
	if (
		safeInteger(row.harga_dasar) &&
		safeInteger(row.total_tambahan) &&
		safeInteger(row.harga) &&
		BigInt(Number(row.harga_dasar)) + BigInt(Number(row.total_tambahan)) !==
			BigInt(Number(row.harga))
	)
		errors.push(`Harga detail ${row.id ?? ''} tidak cocok dengan harga dasar/tambahan`);
}

/** @param {unknown} value */
function validCost(value) {
	const amount = decodeDecimalNumber(value);
	return amount !== null && amount >= 0 && amount <= Number.MAX_SAFE_INTEGER;
}

/** @param {unknown} value @returns {value is Row} */
export function record(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is Row[]} */
export function validAddOns(value) {
	return (
		Array.isArray(value) &&
		value.every(
			(addOn) =>
				record(addOn) &&
				typeof addOn.nama === 'string' &&
				addOn.nama.trim() !== '' &&
				safeInteger(addOn.harga) &&
				(addOn.id == null || typeof addOn.id === 'string')
		)
	);
}

/** @param {Row} row @param {string[]} errors */
function validateDetailSnapshots(row, errors) {
	if (row.snapshot_tambahan != null && typeof row.snapshot_tambahan === 'string') {
		try {
			/** @type {unknown} */ const parsed = JSON.parse(row.snapshot_tambahan);
			if (!validAddOns(parsed)) throw new Error('shape');
			const total = parsed.reduce((sum, addOn) => sum + BigInt(Number(addOn.harga)), 0n);
			if (
				row.total_tambahan != null &&
				safeInteger(row.total_tambahan) &&
				total !== BigInt(Number(row.total_tambahan))
			)
				throw new Error('sum');
		} catch {
			errors.push(`Snapshot snapshot_tambahan detail ${row.id} tidak valid`);
		}
	}
	if (row.snapshot_hpp != null && typeof row.snapshot_hpp === 'string') {
		try {
			/** @type {unknown} */ const parsed = JSON.parse(row.snapshot_hpp);
			// Legacy {total} and checkout {nominal_hpp,...} are explicit supported shapes, not arbitrary JSON.
			if (!record(parsed) || (parsed.total == null && parsed.nominal_hpp == null))
				throw new Error('shape');
			for (const field of ['total', 'nominal_hpp', 'hpp_per_item'])
				if (parsed[field] != null && !validCost(parsed[field])) throw new Error('cost');
			if (
				parsed.jumlah != null &&
				(!safeInteger(parsed.jumlah, 1) || Number(parsed.jumlah) !== Number(row.jumlah))
			)
				throw new Error('quantity');
			for (const field of ['product_id', 'product_name', 'porsi'])
				if (parsed[field] != null && typeof parsed[field] !== 'string') throw new Error('text');
			if (
				parsed.product_id != null &&
				row.produk_id != null &&
				parsed.product_id !== String(row.produk_id)
			)
				throw new Error('product');
			if (
				parsed.ingredients != null &&
				(!Array.isArray(parsed.ingredients) ||
					!parsed.ingredients.every(
						(ingredient) =>
							record(ingredient) &&
							identifier(ingredient.bahan_id) &&
							(ingredient.nama == null || typeof ingredient.nama === 'string') &&
							(ingredient.satuan == null || typeof ingredient.satuan === 'string') &&
							validCost(ingredient.jumlah_per_item) &&
							validCost(ingredient.biaya_per_satuan)
					))
			)
				throw new Error('ingredients');
			// The producer records base-recipe HPP before adding topping HPP; equality would reject valid sales.
			const baseCost = decodeDecimalNumber(parsed.nominal_hpp ?? parsed.total);
			if (
				baseCost !== null &&
				row.nominal_hpp != null &&
				validCost(row.nominal_hpp) &&
				baseCost > Number(row.nominal_hpp)
			)
				throw new Error('hpp exceeds detail');
		} catch {
			errors.push(`Snapshot snapshot_hpp detail ${row.id} tidak valid`);
		}
	}
}

/** @param {Row} row @param {string[]} errors */
function validateReceipt(row, errors) {
	if (row.receipt_snapshot == null) return; // Preserve explicitly unknown legacy content, never synthesize it.
	try {
		if (typeof row.receipt_snapshot !== 'string') throw new Error('type');
		/** @type {unknown} */ const raw = JSON.parse(row.receipt_snapshot);
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('shape');
		const receipt = /** @type {Row} */ (raw);
		if (
			!safeInteger(receipt.total_amount) ||
			!safeInteger(receipt.total_qty, 1) ||
			!Array.isArray(receipt.items)
		)
			throw new Error('totals');
		let amount = 0n,
			quantity = 0n;
		for (const rawItem of receipt.items) {
			if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem))
				throw new Error('item');
			const item = /** @type {Row} */ (rawItem);
			if (!safeInteger(item.jumlah, 1) || !safeInteger(item.harga) || !safeInteger(item.nominal))
				throw new Error('item totals');
			for (const field of ['harga_dasar', 'total_tambahan'])
				if (item[field] != null && !safeInteger(item[field])) throw new Error('item amount');
			for (const field of ['product_id', 'nama', 'gula', 'es', 'catatan'])
				if (item[field] != null && typeof item[field] !== 'string') throw new Error('item text');
			if (item.tambahan != null) {
				if (!Array.isArray(item.tambahan)) throw new Error('addons');
				for (const rawAddon of item.tambahan) {
					if (!rawAddon || typeof rawAddon !== 'object' || Array.isArray(rawAddon))
						throw new Error('addon');
					const addon = /** @type {Row} */ (rawAddon);
					if (
						typeof addon.nama !== 'string' ||
						!addon.nama.trim() ||
						!safeInteger(addon.harga) ||
						(addon.id != null && typeof addon.id !== 'string')
					)
						throw new Error('addon fields');
				}
			}
			/** @type {string[]} */ const lineErrors = [];
			validateLineAmounts(item, lineErrors);
			if (lineErrors.length) throw new Error('line amounts');
			if (
				validAddOns(item.tambahan) &&
				safeInteger(item.total_tambahan) &&
				item.tambahan.reduce((sum, addOn) => sum + BigInt(Number(addOn.harga)), 0n) !==
					BigInt(Number(item.total_tambahan))
			)
				throw new Error('addon sum');
			// Both values have passed the integer machine-number boundary; BigInt prevents sum overflow.
			amount += BigInt(Number(item.nominal));
			quantity += BigInt(Number(item.jumlah));
		}
		if (
			amount !== BigInt(Number(receipt.total_amount)) ||
			quantity !== BigInt(Number(receipt.total_qty))
		)
			throw new Error('sum');
		for (const field of ['cash_received', 'change'])
			if (receipt[field] != null && !safeInteger(receipt[field])) throw new Error('cash');
		if (receipt.committed_at != null && !validTimestamp(receipt.committed_at))
			throw new Error('timestamp');
		if (receipt.customer_name != null && typeof receipt.customer_name !== 'string')
			throw new Error('customer');
		if (receipt.settings != null) {
			if (typeof receipt.settings !== 'object' || Array.isArray(receipt.settings))
				throw new Error('settings');
			const settings = /** @type {Row} */ (receipt.settings);
			for (const field of ['nama_toko', 'alamat', 'ucapan'])
				if (settings[field] != null && typeof settings[field] !== 'string')
					throw new Error('settings fields');
		}
		if (receipt.metode_bayar != null) {
			if (!['tunai', 'non-tunai', 'qris'].includes(String(receipt.metode_bayar)))
				throw new Error('payment');
			if (
				row.metode_bayar != null &&
				(receipt.metode_bayar === 'tunai') !== (row.metode_bayar === 'tunai')
			)
				throw new Error('payment header');
			if (
				receipt.metode_bayar === 'tunai' &&
				receipt.cash_received != null &&
				receipt.change != null &&
				BigInt(Number(receipt.cash_received)) - amount !== BigInt(Number(receipt.change))
			)
				throw new Error('cash change');
		}
		const decoded = decodeReceiptSnapshot(row.receipt_snapshot);
		if (
			!decoded ||
			decoded.total_amount !== decodeDecimalNumber(row.nominal) ||
			(row.jumlah != null && decoded.total_qty !== decodeDecimalNumber(row.jumlah))
		)
			throw new Error('header');
	} catch {
		errors.push(
			`Snapshot struk row ${row.id} tidak valid: shape/nominal/quantity/totals/tanggal tidak cocok`
		);
	}
}

/** Business preflight shared by JSON restore and SQL drill; no mutation/rounding/backfill here. @param {Row} row */
export function validateBukuKasBusiness(row) {
	/** @type {string[]} */ const fieldErrors = [];
	if (row.tipe !== 'in' && row.tipe !== 'out')
		fieldErrors.push(`Tipe kas row ${row.id} tidak valid`);
	if (
		typeof row.jenis !== 'string' ||
		!['pendapatan_usaha', 'beban_usaha', 'lainnya'].includes(row.jenis)
	)
		fieldErrors.push(`Jenis kas row ${row.id} tidak valid`);
	if (
		(row.tipe === 'in' && !['pendapatan_usaha', 'lainnya'].includes(String(row.jenis))) ||
		(row.tipe === 'out' && !['beban_usaha', 'lainnya'].includes(String(row.jenis)))
	)
		fieldErrors.push(`Pasangan tipe/jenis row ${row.id} tidak valid`);
	if (typeof row.sumber !== 'string' || !['pos', 'catat', 'stok'].includes(row.sumber))
		fieldErrors.push(`Sumber kas row ${row.id} tidak valid`);
	if (!validTimestamp(row.waktu)) fieldErrors.push(`Waktu kas row ${row.id} tidak valid`);
	if (!safeInteger(row.nominal))
		fieldErrors.push(`Nominal kas row ${row.id} tidak valid atau melebihi batas aman rupiah`);
	if (row.jumlah != null && !safeInteger(row.jumlah, row.sumber === 'pos' ? 1 : 0))
		fieldErrors.push(`Jumlah header row ${row.id} tidak valid`);
	if (
		row.metode_bayar != null &&
		!['tunai', 'non-tunai', 'qris'].includes(String(row.metode_bayar))
	)
		fieldErrors.push(`Metode bayar row ${row.id} tidak valid`);
	validateText(
		row,
		[
			'deskripsi',
			'nama_pelanggan',
			'metode_bayar',
			'transaction_id',
			'idempotency_key',
			'request_fingerprint',
			'id_sesi_toko',
			'preparation_completed_by'
		],
		fieldErrors
	);
	validateDates(row, fieldErrors);
	validateReceipt(row, fieldErrors);
	return fieldErrors;
}

/** @param {Row} row */
export function validateTransaksiKasirBusiness(row) {
	/** @type {string[]} */ const fieldErrors = [];
	if (!identifier(row.buku_kas_id)) fieldErrors.push(`Detail ${row.id} tanpa induk buku kas valid`);
	if (row.produk_id != null && !identifier(row.produk_id))
		fieldErrors.push(`Produk detail ${row.id} tidak valid`);
	if (!safeInteger(row.jumlah, 1)) fieldErrors.push(`Jumlah detail ${row.id} tidak valid`);
	if (!safeInteger(row.nominal)) fieldErrors.push(`Nominal detail ${row.id} tidak valid`);
	for (const field of ['harga', 'harga_dasar', 'total_tambahan'])
		if (row[field] != null && !safeInteger(row[field]))
			fieldErrors.push(`Nilai ${field} detail ${row.id} tidak valid`);
	if (
		row.nominal_hpp != null &&
		(!isFiniteNumber(row.nominal_hpp) ||
			Number(row.nominal_hpp) < 0 ||
			Number(row.nominal_hpp) > Number.MAX_SAFE_INTEGER)
	)
		fieldErrors.push(`Nilai nominal_hpp detail ${row.id} tidak valid`);
	validateText(
		row,
		[
			'nama_kustom',
			'nama_produk',
			'gula',
			'es',
			'catatan',
			'snapshot_tambahan',
			'snapshot_hpp',
			'transaction_id'
		],
		fieldErrors
	);
	validateDates(row, fieldErrors);
	validateLineAmounts(row, fieldErrors);
	validateDetailSnapshots(row, fieldErrors);
	return fieldErrors;
}
