import {
	validateManualLedgerPatch,
	validateLedgerNominal,
	LedgerValidationError
} from './ledgerValidation';
import { decodeDecimalNumber } from '$lib/utils/currency';
import { DomainError } from './domainError';

export class PurchaseUseCaseError extends DomainError {
	constructor(status: number, message: string) {
		super(status, message);
		this.name = 'PurchaseUseCaseError';
	}
}

export function fail(status: number, message: string): never {
	throw new PurchaseUseCaseError(status, message);
}

interface PurchaseKasInput {
	nominal: unknown;
	metode_bayar: unknown;
	jenis: unknown;
	deskripsi?: unknown;
}

interface PurchaseHppInput {
	jumlah_beli: unknown;
	biaya_beli: unknown;
}

export interface PurchaseInput {
	bahan_id: unknown;
	arah: unknown;
	jumlah: unknown;
	satuan: unknown;
	catatan?: unknown;
	operation_key: unknown;
	kas?: PurchaseKasInput | null;
	update_hpp: unknown;
	/** HPP eksplisit tanpa kas (jalur parse belanja). Hanya tambah. */
	hpp?: PurchaseHppInput | null;
}

export interface PurchaseResult {
	ok: true;
	duplicate: boolean;
	pending_sync?: boolean;
	mutasi_id: string;
	bahan_id: string;
	delta_jumlah: number;
	stok_setelah: number | null;
	kas_id: string | null;
}

interface PurchaseIntent {
	bahan_id: string;
	arah: 'tambah' | 'kurang';
	jumlah: number;
	satuan: string;
	catatan: string | null;
	kas: {
		nominal: number;
		metode_bayar: 'tunai' | 'non-tunai';
		jenis: 'beban_usaha' | 'lainnya';
		deskripsi: string | null;
	} | null;
	update_hpp: boolean;
	hpp: { jumlah_beli: number; biaya_beli: number } | null;
}

function intentText(value: unknown, label: string): string | null {
	if (value == null) return null;
	if (typeof value !== 'string') fail(400, `${label} tidak valid`);
	return value.trim() || null;
}

function purchaseQuantity(value: unknown): number {
	const amount = decodeDecimalNumber(value);
	if (amount === null || amount <= 0) fail(400, 'Jumlah harus angka lebih dari 0');
	if (amount > 1e12) fail(400, 'Jumlah melebihi batas wajar');
	return amount;
}

export function normalizeIntent(input: PurchaseInput): PurchaseIntent {
	if (typeof input.bahan_id !== 'string' || !input.bahan_id) fail(400, 'Bahan tidak valid');
	if (input.arah !== 'tambah' && input.arah !== 'kurang')
		fail(400, 'Arah harus tambah atau kurang');
	if (typeof input.satuan !== 'string' || !input.satuan.trim())
		fail(400, 'Satuan jumlah tidak valid');
	if (input.update_hpp != null && typeof input.update_hpp !== 'boolean')
		fail(400, 'Pilihan pembaruan HPP tidak valid');
	if ((input.update_hpp === true || input.hpp != null) && input.arah !== 'tambah')
		fail(400, 'Pembaruan HPP hanya untuk kulakan (tambah)');
	let kas: PurchaseIntent['kas'] = null;
	let hpp: PurchaseIntent['hpp'] = null;
	try {
		if (input.kas != null) {
			if (typeof input.kas !== 'object' || Array.isArray(input.kas)) fail(400, 'Kas tidak valid');
			const checked = validateManualLedgerPatch(
				{
					nominal: input.kas.nominal,
					jenis: input.kas.jenis,
					metode_bayar: input.kas.metode_bayar
				},
				{ tipe: 'out', jenis: 'beban_usaha' }
			);
			kas = {
				nominal: checked.nominal as number,
				metode_bayar: checked.metode_bayar as 'tunai' | 'non-tunai',
				jenis: checked.jenis as 'beban_usaha' | 'lainnya',
				deskripsi: intentText(input.kas.deskripsi, 'Deskripsi kas')
			};
		}
		if (input.hpp != null) {
			if (typeof input.hpp !== 'object' || Array.isArray(input.hpp)) fail(400, 'HPP tidak valid');
			hpp = {
				jumlah_beli: purchaseQuantity(input.hpp.jumlah_beli),
				biaya_beli: validateLedgerNominal(input.hpp.biaya_beli)
			};
		}
	} catch (error) {
		if (error instanceof LedgerValidationError) fail(error.status, error.message);
		throw error;
	}
	return {
		bahan_id: input.bahan_id,
		arah: input.arah,
		jumlah: purchaseQuantity(input.jumlah),
		satuan: input.satuan.trim().toLowerCase(),
		catatan: intentText(input.catatan, 'Catatan')?.slice(0, 160) || null,
		kas,
		update_hpp: input.update_hpp === true,
		hpp
	};
}
