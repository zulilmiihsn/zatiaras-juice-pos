import { getContext, setContext } from 'svelte';
import type { createPosCart } from '$lib/stores/posCart.svelte';
import type { AddOn, Category, Product } from '$lib/types/product';
import type { readKioskSession } from '$lib/server/kiosk/kioskSession';

export type KioskPosSession = NonNullable<Awaited<ReturnType<typeof readKioskSession>>> & {
	pairedWebSession?: boolean;
};

const key = Symbol('kiosk-pos-session');

export const KIOSK_PAYMENT_UNCERTAIN = 'kiosk-payment-uncertain';

export type KioskReviewEntry = {
	id: string;
	customerName: string;
	payment: 'tunai' | 'qris';
	total: number;
	message: string;
};

type KioskPosContext = {
	session: KioskPosSession;
	cart: ReturnType<typeof createPosCart>;
	offline: () => boolean;
	queueReady: () => boolean;
	queued: () => { pending: number; review: KioskReviewEntry[] };
};

export function provideKioskPos(read: () => KioskPosContext | null) {
	setContext(key, read);
}

export function getKioskPos() {
	return getContext<() => KioskPosContext | null>(key)?.() ?? null;
}

export function kioskPosCartKey(branch: string, userId: string, shiftId: string | null) {
	return `pos_kiosk_cart:${JSON.stringify([branch, userId, shiftId])}`;
}

export function kioskDisplayCatalog(rows: KioskPosSession['products']) {
	const categories = new Map<string | number, Category>();
	const addOns = new Map<string | number, AddOn>();
	const products: Product[] = rows.map((row) => {
		if (row.category) categories.set(row.category.id, { ...row.category, is_active: true });
		for (const extra of row.addOns) addOns.set(extra.id, { ...extra, is_active: true });
		return {
			id: row.id,
			nama: row.nama,
			harga: row.harga,
			harga_jumbo: row.hargaJumbo,
			tipe: row.tipe,
			kategori_id: row.category?.id ?? null,
			gambar: row.gambar,
			deskripsi: row.deskripsi,
			ekstra_ids: row.addOns.map((extra) => extra.id),
			is_active: true
		};
	});
	return { products, categories: [...categories.values()], addOns: [...addOns.values()] };
}

export function isKioskTemporaryStatus(status: number) {
	return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export class KioskServiceUnavailable extends Error {
	constructor() {
		super('Server kasir sementara tidak dapat dihubungi.');
	}
}

export function isKioskTransportError(cause: unknown) {
	return (
		cause instanceof TypeError ||
		cause instanceof KioskServiceUnavailable ||
		(cause instanceof DOMException &&
			(cause.name === 'TimeoutError' || cause.name === 'AbortError'))
	);
}

export class KioskSessionExpired extends Error {
	constructor() {
		super('Sesi atau perangkat tidak cocok. Masuk kembali dengan akun dan cabang yang sama.');
	}
}

export async function fetchKioskPos(): Promise<KioskPosSession | null> {
	const response = await fetch('/api/pos/kiosk', {
		cache: 'no-store',
		signal: AbortSignal.timeout(8000)
	});
	if (response.status === 401) return null;
	if (response.status === 403 || response.status === 409) throw new KioskSessionExpired();
	if (isKioskTemporaryStatus(response.status)) throw new KioskServiceUnavailable();
	if (!response.ok) throw new Error('Status kasir sementara tidak dapat diperiksa.');
	const session = (await response.json()) as KioskPosSession;
	if (!session?.shiftStatus) throw new Error('Respons status kasir tidak valid.');
	// The coordinator can report an outage with a successful HTTP response.
	if (session.shiftStatus.state === 'unknown') throw new KioskServiceUnavailable();
	return session;
}
