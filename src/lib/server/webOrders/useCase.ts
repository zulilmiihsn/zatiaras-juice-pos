/**
 * Pesanan web di Antrean POS.
 *
 * Alur: pelanggan memesan di situs lalu membayar QRIS statis dengan nominal unik. Pesanan tidak
 * masuk buku kas sampai kasir memastikan uang QRIS masuk dan menekan Terima. Saat itu
 * dijalankan checkout POS biasa (idempoten per kode web), jadi omzet, stok, struk, dan nomor
 * antrean sama seperti pesanan dari kasir dan kartunya langsung berada di tab Diproses.
 *
 * Situs pesan adalah sumber pesanan menunggu; POS tidak menyalin tabelnya. Gagal menghubungi
 * situs tidak pernah mengganggu pesanan kasir: daftar kosong dengan penanda `unavailable`.
 */
import type { BranchContext } from '../branchResolver';
import { getD1Database } from '../branchResolver';
import { executeCheckout } from '../checkout/checkoutUseCase';
import { buildPosQuote } from '../checkout/quoteUseCase';
import type { CheckoutSession } from '../checkout/types';
import { getHeaderByIdempotency } from '../orderQueue/repository';
import { hasKioskFence } from '../kiosk/kioskFence';
import { requestKioskWebOrder } from '../kiosk/kioskWebOrder';
import {
	fetchWebOrderQueue,
	listWebOrders,
	readWebOrdersConfig,
	setWebOrderState,
	WEB_ORDER_ID,
	type WebOrderQueue
} from './client';
import {
	buildCheckoutItems,
	customerLabel,
	outletForBranch,
	webKey,
	webKeys,
	webOrderIdFromKey
} from './mapping';
import { loadPublicMenu } from './publicMenu';
import { findCommittedKeys, findCommittedSales, loadProductIdsByName } from './repository';
import {
	WebOrderError,
	type FetchLike,
	type GroupReview,
	type WebOrder,
	type WebOrderState,
	type WebSaleReceipt,
	type WebOrdersConfig
} from './types';

export interface WebOrderDeps {
	fetchImpl?: FetchLike;
}

export interface WebOrderList {
	contacts?: Record<string, string>;
	/** False bila situs pesan belum disambungkan atau cabang ini tidak menerima pesanan web. */
	enabled: boolean;
	/** True bila situs pesan tidak bisa dihubungi saat ini; daftar kosong bukan berarti tidak ada pesanan. */
	unavailable: boolean;
	orders: WebOrder[];
}

type Env = Record<string, unknown> | undefined;

function setup(
	platform: App.Platform | undefined,
	branch: BranchContext
): { config: WebOrdersConfig; outletId: string } | null {
	const config = readWebOrdersConfig(platform?.env as Env);
	const outletId = outletForBranch(branch);
	return config && outletId ? { config, outletId } : null;
}

function requireSetup(platform: App.Platform | undefined, branch: BranchContext) {
	const ready = setup(platform, branch);
	if (!ready) throw new WebOrderError(503, 'Pesanan web belum tersambung untuk cabang ini');
	return ready;
}

/** Kerja tambahan yang tidak boleh menggagalkan respons utama (sinkron status ke situs pesan). */
export function scheduleBestEffort(
	platform: App.Platform | undefined,
	label: string,
	task: () => Promise<void>
): Promise<void> {
	const run = task().catch((error: unknown) => {
		console.warn(`[web-orders] ${label} gagal (best-effort)`, error);
	});
	platform?.context?.waitUntil(run);
	return run;
}

async function pushStates(
	config: WebOrdersConfig,
	outletId: string,
	id: string,
	states: WebOrderState[],
	fetchImpl: FetchLike | undefined,
	nomorHarian?: number | null,
	sale?: WebSaleReceipt
): Promise<void> {
	for (const to of states) {
		// Web acknowledges already-applied progress with 200. A conflict can instead mean a refund.
		const state = await setWebOrderState(
			config,
			outletId,
			id,
			to,
			fetchImpl,
			to === 'CONFIRMED' ? nomorHarian : undefined,
			to === 'CONFIRMED' ? sale : undefined
		);
		if (state === 'illegal')
			throw new WebOrderError(409, 'Status pesanan berbeda. Periksa pembayaran di situs pesanan.');
		if (state === 'not_found')
			throw new WebOrderError(404, 'Pesanan tidak ditemukan di situs pesan');
		if (state === 'closed')
			throw new WebOrderError(410, 'Pesanan web sudah kedaluwarsa atau dibatalkan');
	}
}

/** Status situs pesan yang seharusnya bagi pesanan yang sudah menjadi penjualan POS. */
function statesFromHeader(header: {
	preparation_state: string | null;
	preparation_started_at: string | null;
}): WebOrderState[] {
	if (header.preparation_state === 'done') return ['CONFIRMED', 'PREPARING', 'READY'];
	if (header.preparation_started_at) return ['CONFIRMED', 'PREPARING'];
	return ['CONFIRMED'];
}

export async function listWebOrdersForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	deps: WebOrderDeps = {}
): Promise<WebOrderList> {
	const ready = setup(platform, branch);
	if (!ready) return { enabled: false, unavailable: false, orders: [] };
	let queue: WebOrderQueue;
	try {
		queue = await fetchWebOrderQueue(ready.config, ready.outletId, deps.fetchImpl);
	} catch (error) {
		if (error instanceof WebOrderError) return { enabled: true, unavailable: true, orders: [] };
		throw error;
	}
	const db = getD1Database(platform?.env as Env, branch);
	const coordinated = await hasKioskFence(db, branch);
	const { orders, reconcile } = queue;
	const committed = await findCommittedSales(
		db,
		branch,
		[
			...orders.filter((order) => order.state !== 'PENDING_APPROVAL').map((order) => order.id),
			...reconcile.keys()
		].flatMap(webKeys)
	);
	// The web retains unfinished progress until the POS projection catches up. Subsequent
	// polls retry missing transitions only, including a failed READY after the cashier accepted.
	for (const [id, current] of reconcile) {
		const [legacy, kiosk] = webKeys(id);
		const header = committed.get(kiosk) ?? committed.get(legacy);
		if (!header) continue;
		const states = statesFromHeader(header);
		const index = current === 'EXPIRED' ? -1 : states.indexOf(current);
		if (index === states.length - 1 || (index === -1 && current !== 'EXPIRED')) continue;
		void scheduleBestEffort(platform, `susul status ${branch}/${id}/${current}`, () =>
			pushStates(
				ready.config,
				ready.outletId,
				id,
				states.slice(index + 1),
				deps.fetchImpl,
				header.nomor_harian,
				{ committedAt: Date.parse(header.waktu), total: header.nominal }
			)
		);
	}
	const waiting: WebOrder[] = [];
	for (const order of orders) {
		if (order.state === 'PENDING_APPROVAL') {
			waiting.push(order);
			continue;
		}
		const key = webKeys(order.id).find((candidate) => committed.has(candidate));
		if (!key) {
			if (coordinated) {
				try {
					const prior = await requestKioskWebOrder(platform, branch, {
						action: 'inspect',
						orderId: order.id
					});
					if (prior.status === 'rejected') {
						// Sudah ditolak di koordinator kios tetapi sinkron CANCELLED ke web sempat gagal: susul.
						void scheduleBestEffort(platform, `susul tolak ${order.id}`, async () => {
							await setWebOrderState(
								ready.config,
								ready.outletId,
								order.id,
								'CANCELLED',
								deps.fetchImpl
							);
						});
						continue;
					}
					if ('orderNumber' in prior) {
						// Sudah diterima di koordinator kios sebelum proyeksi D1 selesai: susul status ke web.
						void scheduleBestEffort(platform, `susul terima ${order.id}`, async () => {
							await pushStates(
								ready.config,
								ready.outletId,
								order.id,
								['CONFIRMED', 'PREPARING'],
								deps.fetchImpl,
								prior.orderNumber,
								prior.sale
							);
						});
						continue;
					}
				} catch {
					// Bila koordinator sedang tak terjangkau saat inspect, tampilkan sebagai menunggu agar antrean tetap terbaca.
				}
			}
			waiting.push(order);
			continue;
		}
		// Sudah jadi penjualan POS tetapi situs pesan belum tahu (sinkron saat Terima gagal): susul.
		const header = committed.get(key)!;
		void scheduleBestEffort(platform, `susul status ${branch}/${order.id}`, () =>
			pushStates(
				ready.config,
				ready.outletId,
				order.id,
				statesFromHeader(header),
				deps.fetchImpl,
				header.nomor_harian,
				{ committedAt: Date.parse(header.waktu), total: header.nominal }
			)
		);
	}
	return {
		enabled: true,
		unavailable: false,
		orders: waiting,
		...(Object.keys(queue.contacts).length ? { contacts: queue.contacts } : {})
	};
}

export interface AcceptWebOrderResult {
	nomor_harian: number | null;
	idempotent: boolean;
	/** False bila checkout berhasil tetapi situs pesan belum bisa diberi tahu; disusul otomatis. */
	webSynced: boolean;
}

export async function acceptWebOrder(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: CheckoutSession,
	orderId: string,
	options: WebOrderDeps & { verifiedKioskPayTotal?: number } = {}
): Promise<AcceptWebOrderResult> {
	if (!WEB_ORDER_ID.test(orderId)) throw new WebOrderError(400, 'Kode pesanan web tidak valid');
	const { config, outletId } = requireSetup(platform, branch);
	const db = getD1Database(platform?.env as Env, branch);
	const key = webKey(orderId);
	const coordinated = await hasKioskFence(db, branch);
	const confirm = async (
		nomor_harian: number | null,
		idempotent: boolean,
		sale: WebSaleReceipt
	) => {
		try {
			await pushStates(
				config,
				outletId,
				orderId,
				['CONFIRMED', 'PREPARING'],
				options.fetchImpl,
				nomor_harian,
				sale
			);
			return { nomor_harian, idempotent, webSynced: true };
		} catch (error) {
			if (!(error instanceof WebOrderError)) throw error;
			return { nomor_harian, idempotent, webSynced: false };
		}
	};
	if (coordinated) {
		// A retry may arrive before the coordinator's outbox has projected to D1.
		const legacy = await getHeaderByIdempotency(db, branch, key);
		if (legacy)
			return confirm(legacy.nomor_harian, true, {
				committedAt: Date.parse(legacy.waktu),
				total: legacy.nominal
			});
		const prior = await requestKioskWebOrder(platform, branch, { action: 'inspect', orderId });
		if ('orderNumber' in prior) return confirm(prior.orderNumber, true, prior.sale);
		if (prior.status === 'rejected') throw new WebOrderError(409, 'Pesanan web sudah ditolak');
	}

	let orders: WebOrder[];
	try {
		orders = await listWebOrders(config, outletId, options.fetchImpl);
	} catch (error) {
		if (error instanceof WebOrderError) {
			throw new WebOrderError(502, 'Situs pesan tidak merespons. Coba lagi sebentar.');
		}
		throw error;
	}
	const order = orders.find((candidate) => candidate.id === orderId);
	if (!order) {
		// Sudah diterima di perangkat lain: jawab idempoten lewat checkout yang sama bila datanya ada.
		const committed = await findCommittedSales(db, branch, webKeys(orderId));
		const prior = committed.get(key);
		if (prior)
			return confirm(prior.nomor_harian, true, {
				committedAt: Date.parse(prior.waktu),
				total: prior.nominal
			});
		throw new WebOrderError(404, 'Pesanan web tidak ditemukan atau sudah kedaluwarsa');
	}
	if (order.state === 'PENDING_APPROVAL') {
		throw new WebOrderError(409, 'Setujui pesanan grup dan tunggu pembayaran sebelum menerima.');
	}
	if (order.expiresAt !== undefined && order.expiresAt < Date.now())
		throw new WebOrderError(409, 'Waktu pembayaran pesanan sudah habis.');
	if (order.channel === 'KIOSK' && options.verifiedKioskPayTotal !== order.payTotal) {
		throw new WebOrderError(
			409,
			'Cocokkan kode pesanan, bukti bayar, dan nominal QRIS yang masuk.'
		);
	}

	const legacyProducts = order.items.some((item) => item.posProductId === undefined)
		? await loadProductIdsByName(db, branch)
		: undefined;
	const { items, missing } = buildCheckoutItems(order, legacyProducts);
	if (missing.length > 0) {
		throw new WebOrderError(
			422,
			`Menu belum cocok dengan POS: ${missing.join(', ')}. Samakan nama menu atau tolak pesanan ini`
		);
	}

	if (coordinated) {
		const result = await requestKioskWebOrder(platform, branch, {
			action: 'accept',
			expiresAt: order.expiresAt,
			orderId,
			actorId: session.userId,
			total: order.total,
			customerName: customerLabel(order),
			lines: items.map((item, index) => ({
				productId: item.product_id,
				qty: item.jumlah,
				unitPrice: item.unitPrice,
				portion: item.porsi === 'jumbo' ? 'jumbo' : 'reguler',
				addOnIds: item.add_on_ids,
				addOns: order.items[index].addOns,
				gula: item.gula ?? undefined,
				es: item.es ?? undefined,
				catatan: item.catatan ?? undefined
			}))
		});
		if (!('orderNumber' in result))
			throw new WebOrderError(409, 'Pesanan web tidak dapat diterima');
		return confirm(result.orderNumber, result.status === 'replayed', result.sale);
	}

	// Quote POS memeriksa harga tambahan, tetapi hanya menu cabang yang memuat penugasan per produk.
	if (items.some((item) => item.add_on_ids.length || item.porsi === 'jumbo')) {
		const menu = await loadPublicMenu(platform, outletId, true);
		for (const item of items) {
			const product = menu.items.find((entry) => entry.id === item.product_id);
			if (
				!product ||
				(item.porsi === 'jumbo' && !product.jumboPrice) ||
				item.add_on_ids.some((id) => !product.addOns?.some((extra) => extra.id === id))
			)
				throw new WebOrderError(409, 'Porsi atau tambahan tidak tersedia untuk produk ini');
		}
	}
	const checkoutItems = items.map(({ unitPrice: _unitPrice, ...rest }) => rest);
	// Harga selalu dihitung ulang dari katalog POS. Beda dengan harga web ditolak, bukan diam-diam dipilih.
	const quote = await buildPosQuote(platform, branch, session, { items: checkoutItems });
	for (const [index, line] of quote.items.entries()) {
		const item = order.items[index];
		const selected = item.addOns ?? [];
		if (
			line.line_total !== item.unitPrice * item.qty ||
			line.add_ons.length !== selected.length ||
			line.add_ons.some(
				({ id, nama, harga }, i) =>
					id !== selected[i].id || nama !== selected[i].name || harga !== selected[i].price
			)
		) {
			throw new WebOrderError(
				409,
				'Harga atau tambahan di POS berbeda dari pesanan web. Jangan tagih ulang. Cocokkan bukti QRIS dan riwayat dengan pemilik.'
			);
		}
	}
	if (quote.total_amount !== order.total) {
		throw new WebOrderError(
			409,
			`Harga di POS (Rp${quote.total_amount.toLocaleString('id-ID')}) berbeda dari harga di web (Rp${order.total.toLocaleString('id-ID')}). Jangan tagih ulang. Cocokkan bukti QRIS dan riwayat dengan pemilik.`
		);
	}

	const result = await executeCheckout({
		webOrderExpiresAt: order.expiresAt,
		db,
		branch,
		session,
		platform,
		rawBody: {
			idempotency_key: key,
			metode_bayar: 'qris',
			nama_pelanggan: customerLabel(order),
			items: checkoutItems,
			quote_token: quote.quote_token
		}
	});

	return confirm(result.data.nomor_harian, result.idempotent, {
		committedAt: Date.parse(result.data.committed_at),
		total: result.data.total_amount
	});
}

export async function rejectWebOrder(
	platform: App.Platform | undefined,
	branch: BranchContext,
	orderId: string,
	deps: WebOrderDeps = {}
): Promise<void> {
	if (!WEB_ORDER_ID.test(orderId)) throw new WebOrderError(400, 'Kode pesanan web tidak valid');
	const { config, outletId } = requireSetup(platform, branch);
	const db = getD1Database(platform?.env as Env, branch);
	if ((await findCommittedKeys(db, branch, webKeys(orderId))).size > 0) {
		throw new WebOrderError(409, 'Pesanan ini sudah diterima dan masuk penjualan');
	}
	const orders = await listWebOrders(config, outletId, deps.fetchImpl);
	const order = orders.find((item) => item.id === orderId);
	if (!order) throw new WebOrderError(404, 'Pesanan web tidak ditemukan atau sudah kedaluwarsa');
	if (order.state === 'PENDING_APPROVAL') {
		throw new WebOrderError(409, 'Gunakan tombol Tolak permintaan untuk pesanan grup ini.');
	}
	if (order.state === 'PAID') {
		throw new WebOrderError(
			409,
			'Pesanan sudah dibayar. Pengembalian dana harus diproses terpisah.'
		);
	}
	if (await hasKioskFence(db, branch)) {
		const reserved = await requestKioskWebOrder(platform, branch, { action: 'reject', orderId });
		if (reserved.status !== 'rejected')
			throw new WebOrderError(409, 'Pesanan ini sudah diterima dan masuk penjualan');
	}
	const result = await setWebOrderState(config, outletId, orderId, 'CANCELLED', deps.fetchImpl);
	if (result === 'not_found') throw new WebOrderError(404, 'Pesanan web tidak ditemukan');
	if (result === 'illegal' || result === 'closed') {
		throw new WebOrderError(409, 'Pesanan sudah diproses atau kedaluwarsa, tidak bisa ditolak');
	}
}

export async function reviewGroupOrder(
	platform: App.Platform | undefined,
	branch: BranchContext,
	orderId: string,
	to: GroupReview,
	deps: WebOrderDeps = {}
): Promise<void> {
	const { config, outletId } = requireSetup(platform, branch);
	const result = await setWebOrderState(config, outletId, orderId, to, deps.fetchImpl);
	if (result === 'not_found') throw new WebOrderError(404, 'Pesanan grup tidak ditemukan');
	if (result === 'illegal' || result === 'closed') {
		throw new WebOrderError(409, 'Permintaan grup sudah ditinjau atau tidak tersedia.');
	}
}

/**
 * Teruskan kemajuan antrean POS ke situs pesan agar pelanggan melihat Diproses dan Siap diambil.
 * Hanya untuk penjualan yang berasal dari pesanan web, baik checkout pusat maupun kios.
 */
export async function syncWebOrderProgress(
	platform: App.Platform | undefined,
	branch: BranchContext,
	idempotencyKey: string,
	target: 'pending' | 'processing' | 'done',
	deps: WebOrderDeps & { queueNumber?: number | null } = {}
): Promise<void> {
	const orderId = webOrderIdFromKey(idempotencyKey);
	const ready = orderId ? setup(platform, branch) : null;
	if (!orderId || !ready) return;
	if (target === 'pending') return;
	// The website may have missed an earlier update while the POS kept working.
	const states: WebOrderState[] = ['CONFIRMED', 'PREPARING'];
	if (target === 'done') states.push('READY');
	await pushStates(ready.config, ready.outletId, orderId, states, deps.fetchImpl, deps.queueNumber);
}
