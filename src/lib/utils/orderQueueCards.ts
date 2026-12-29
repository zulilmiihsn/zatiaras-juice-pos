import type { OrderQueueItem } from '$lib/server/orderQueue/types';
import {
	type OrderTarget,
	type StatusIntent,
	isOrderTarget,
	normalizeCard
} from './orderQueueLocal';

export interface UiOrderItem {
	nama: string;
	jumlah: number;
	gula: string | null;
	es: string | null;
	catatan: string | null;
	tambahan: Array<{ nama: string }>;
}

export interface UiOrder {
	production?: 'device' | 'coordinator';
	sequence?: number;
	idempotency_key: string;
	buku_kas_id: string | null;
	transaction_id: string;
	nominal: number | null;
	/** Nomor antrean harian resmi. Null = antrean lokal belum sinkron. */
	nomor_harian: number | null;
	nama_pelanggan: string | null;
	waktu: string;
	preparation_state: OrderTarget;
	preparation_revision: number;
	preparation_completed_at: string | null;
	items: UiOrderItem[];
	unsynced: boolean;
}

const MAX_NAME_LENGTH = 80;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function toUiItem(raw: unknown): UiOrderItem | null {
	if (!isRecord(raw)) return null;
	const jumlah = Number(raw.jumlah);
	if (!Number.isInteger(jumlah) || jumlah <= 0 || jumlah > 99) return null;
	const tambahanRaw = Array.isArray(raw.tambahan) ? raw.tambahan : [];
	return {
		nama: String(raw.nama ?? 'Item').slice(0, MAX_NAME_LENGTH) || 'Item',
		jumlah,
		gula: typeof raw.gula === 'string' && raw.gula ? raw.gula.slice(0, 24) : null,
		es: typeof raw.es === 'string' && raw.es ? raw.es.slice(0, 24) : null,
		catatan: typeof raw.catatan === 'string' && raw.catatan ? raw.catatan.slice(0, 160) : null,
		tambahan: tambahanRaw
			.filter(isRecord)
			.slice(0, 20)
			.map((a) => ({ nama: String(a.nama ?? '').slice(0, MAX_NAME_LENGTH) }))
			.filter((a) => a.nama)
	};
}

/** Kartu lokal dari transaksi POS offline: gabung receipt + request (porsi jumbo). Murni. */
export function buildLocalCardFromPending(
	pending: Record<string, unknown>,
	branch: string
): UiOrder | null {
	if (pending.type !== 'pos_transaction') return null;
	if (typeof pending.branch === 'string' && pending.branch.toLowerCase() !== branch.toLowerCase()) {
		return null;
	}
	const request = isRecord(pending.request) ? pending.request : null;
	const receipt = isRecord(pending.receipt) ? pending.receipt : null;
	const key = request && typeof request.idempotency_key === 'string' ? request.idempotency_key : '';
	if (!key || key.length < 8 || key.length > 120) return null;
	if (!receipt || !Array.isArray(receipt.items)) return null;
	const requestItems = request && Array.isArray(request.items) ? request.items : [];
	const items: UiOrderItem[] = [];
	const count = Math.min(receipt.items.length, 100);
	for (let i = 0; i < count; i++) {
		const parsed = toUiItem(receipt.items[i]);
		if (!parsed) continue;
		const reqItem = isRecord(requestItems[i]) ? (requestItems[i] as Record<string, unknown>) : null;
		const porsi = reqItem && typeof reqItem.porsi === 'string' ? reqItem.porsi.toLowerCase() : '';
		if (porsi === 'jumbo' && !/\(jumbo\)/i.test(parsed.nama)) {
			parsed.nama = `${parsed.nama} (Jumbo)`.slice(0, MAX_NAME_LENGTH);
		}
		items.push(parsed);
	}
	if (!items.length) return null;
	const summary = isRecord(pending.summary) ? pending.summary : null;
	const rawAmount = receipt.total_amount ?? summary?.total_amount;
	const amount = rawAmount == null ? NaN : Number(rawAmount);
	const createdAt =
		typeof summary?.created_at === 'string' && summary.created_at
			? String(summary.created_at)
			: typeof pending.created_at === 'string'
				? String(pending.created_at)
				: new Date().toISOString();
	return {
		idempotency_key: key,
		buku_kas_id: null,
		transaction_id: key,
		nominal: Number.isFinite(amount) && amount >= 0 ? amount : null,
		// Nomor resmi hanya ada sesudah server commit (saat replay sinkron).
		nomor_harian: null,
		nama_pelanggan:
			request && typeof request.nama_pelanggan === 'string' && request.nama_pelanggan
				? String(request.nama_pelanggan).slice(0, 60)
				: null,
		waktu: createdAt,
		// Checkout menyimpan preparation_started_at saat commit (statementBuilder), jadi setelah
		// sinkron pesanan ini berstatus Diproses; kartu lokal harus sama agar tidak pindah tab.
		preparation_state: 'processing',
		preparation_revision: 0,
		preparation_completed_at: null,
		items,
		unsynced: true
	};
}

/**
 * Gabung server + antrean offline lokal + intent status. Murni, tanpa IO.
 * Kunci dedup: idempotency_key. Intent = target terakhir menang.
 */
export function mergeQueueWithLocal(
	serverItems: OrderQueueItem[],
	pendings: Array<Record<string, unknown>>,
	intents: StatusIntent[],
	branch: string,
	userId: string,
	production: UiOrder[] = []
): UiOrder[] {
	const byKey = new Map<string, UiOrder>();
	for (const item of serverItems) {
		const key = String(item.idempotency_key || '');
		if (!key || byKey.has(key)) continue;
		byKey.set(key, {
			idempotency_key: key,
			buku_kas_id: item.buku_kas_id ?? null,
			transaction_id: String(item.transaction_id || key),
			nominal:
				item.nominal != null && Number.isFinite(Number(item.nominal)) ? Number(item.nominal) : null,
			nomor_harian:
				item.nomor_harian != null && Number.isInteger(Number(item.nomor_harian))
					? Number(item.nomor_harian)
					: null,
			nama_pelanggan: item.nama_pelanggan ? String(item.nama_pelanggan).slice(0, 60) : null,
			waktu: String(item.waktu),
			preparation_state: isOrderTarget(item.preparation_state) ? item.preparation_state : 'pending',
			preparation_revision: Number(item.preparation_revision ?? 0),
			preparation_completed_at: item.preparation_completed_at ?? null,
			items: Array.isArray(item.items)
				? item.items
						.slice(0, 100)
						.map((raw) => toUiItem(raw))
						.filter((v): v is UiOrderItem => v !== null)
				: [],
			unsynced: false
		});
	}
	// Prefer official D1 rows, then acknowledged coordinator receipts, then device-only copies.
	for (const card of production) {
		const existing = byKey.get(card.idempotency_key);
		if (!existing) byKey.set(card.idempotency_key, { ...card });
		// D1 checkout can be visible before its status update. An explicit reopen wins.
		else if (
			card.production === 'coordinator' &&
			card.preparation_state === 'done' &&
			existing.preparation_revision === 0 &&
			existing.preparation_state === 'processing'
		) {
			existing.preparation_state = 'done';
			existing.preparation_completed_at = card.preparation_completed_at;
			existing.production = 'coordinator';
			existing.sequence = card.sequence;
		}
	}
	for (const intent of intents) {
		if (
			intent.branch.toLowerCase() !== branch.toLowerCase() ||
			intent.userId !== userId ||
			byKey.has(intent.idempotency_key)
		)
			continue;
		const card = normalizeCard(intent.card, intent.idempotency_key);
		if (card) byKey.set(intent.idempotency_key, card);
	}
	for (const pending of pendings) {
		const card = buildLocalCardFromPending(pending, branch);
		if (!card || byKey.has(card.idempotency_key)) continue;
		byKey.set(card.idempotency_key, card);
	}
	for (const intent of intents) {
		if (intent.branch.toLowerCase() !== branch.toLowerCase() || intent.userId !== userId) continue;
		const card = byKey.get(intent.idempotency_key);
		if (!card) continue;
		card.preparation_state = intent.target;
		card.unsynced = true;
		card.preparation_completed_at =
			intent.target === 'done' ? new Date(intent.updated_at).toISOString() : null;
	}
	const compare = (left: string, right: string): number =>
		left < right ? -1 : left > right ? 1 : 0;
	const rank = (state: OrderTarget): number =>
		state === 'pending' ? 0 : state === 'processing' ? 1 : 2;
	return [...byKey.values()].sort((a, b) => {
		if (a.preparation_state !== b.preparation_state) {
			return rank(a.preparation_state) - rank(b.preparation_state);
		}
		if (a.preparation_state !== 'done') {
			return (
				compare(a.waktu, b.waktu) ||
				compare(a.buku_kas_id ?? a.idempotency_key, b.buku_kas_id ?? b.idempotency_key)
			);
		}
		return (
			compare(b.preparation_completed_at ?? b.waktu, a.preparation_completed_at ?? a.waktu) ||
			compare(b.buku_kas_id ?? b.idempotency_key, a.buku_kas_id ?? a.idempotency_key)
		);
	});
}

/**
 * Saring kartu antrean berdasarkan nama pelanggan atau nomor harian.
 * Murni, tanpa IO: dipakai daftar online, snapshot offline, dan kartu lokal
 * yang belum sinkron. Kata kunci angka mencocokkan sebagian nomor
 * ("42" cocok 42/142; "042" dinormalisasi dulu); nama dicocokkan sebagian
 * tanpa peduli kapital. Beberapa kata digabung AND ("142 haura" wajib cocok
 * nomor sekaligus nama, urutan bebas). Hanya mencari pada kartu yang sudah
 * dimuat.
 */
export function filterQueueOrders(items: UiOrder[], keyword: string): UiOrder[] {
	const tokens = keyword.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (!tokens.length) return items;
	return items.filter((card) => {
		const nama = card.nama_pelanggan ? card.nama_pelanggan.toLowerCase() : '';
		const nomor = card.nomor_harian != null ? String(card.nomor_harian) : null;
		return tokens.every((token) => {
			if (nama && nama.includes(token)) return true;
			const nomorQuery = token.replace(/^0+/, '') || '0';
			if (nomor != null && nomor.includes(nomorQuery)) return true;
			return false;
		});
	});
}
