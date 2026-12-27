export interface WebOrderAddOn {
	id: string;
	name: string;
	price: number;
}

/** Bentuk pesanan web (zatiarasjuice) yang menunggu cek pembayaran QRIS oleh kasir. */
export interface WebOrderItem {
	menuItemId: string;
	posProductId?: string;
	name?: string;
	qty: number;
	/** Harga satu porsi, termasuk seluruh tambahan. */
	unitPrice: number;
	addOns?: WebOrderAddOn[];
	note?: string;
	size?: 'REG' | 'JUMBO';
	sweet?: 'NORMAL' | 'LESS' | 'NONE';
	ice?: 'NORMAL' | 'LESS' | 'NONE';
}

export interface WebOrder {
	whatsapp?: string;
	expiresAt?: number;
	/** Kode pesanan web, mis. ZT-ABC234. Dipakai juga sebagai bagian idempotency key POS. */
	id: string;
	outletId: string;
	state: 'AWAITING_CASHIER' | 'PAID' | 'PENDING_APPROVAL';
	channel?: 'KIOSK';
	group?: { whatsapp: string; pickupAt: number; retryPayment?: boolean };
	name: string;
	pickupNote: string | null;
	note: string | null;
	/** Harga menu. Omzet POS memakai angka ini, bukan nominal QRIS. */
	total: number;
	/** Kode unik 1-99 yang ditambahkan ke nominal QRIS agar bisa dicocokkan dengan uang masuk. */
	/** Pembayaran terverifikasi server, pesanan menunggu persetujuan, dan pesanan di outlet memakai 0. */
	uniqueCode: number;
	/** Nominal persis yang harus masuk lewat QRIS: total + kode unik. */
	payTotal: number;
	items: WebOrderItem[];
	createdAt: number;
}

export interface WebOrdersConfig {
	baseUrl: string;
	token: string;
}

export interface WebSaleReceipt {
	committedAt: number;
	total: number;
}

export type GroupReview = 'APPROVED' | 'REJECTED';
export type WebOrderState = 'CONFIRMED' | 'PREPARING' | 'READY' | 'CANCELLED' | GroupReview;

import { DomainError } from '../domainError';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class WebOrderError extends DomainError {
	constructor(status: number, message: string) {
		super(status, message);
		this.name = 'WebOrderError';
	}
}
