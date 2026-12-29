import { branchContext } from '../../lib/server/branchResolver';
import { createTestD1 } from './testD1';

export const TOKEN = 'web-orders-test-token-24-chars-min';
export const { db, close } = await createTestD1();
export const samarinda = branchContext('samarinda');
export const session = { userId: 'owner-web', username: 'owner', role: 'pemilik' };
export const kasirSession = { userId: 'kasir-web', username: 'kasir', role: 'kasir' };
export const env = {
	DB_SAMARINDA_GROUP: db,
	POS_PRICE_SIGNING_KEY: 'web-orders-test-key-32-bytes-minimum',
	POS_PRICE_SIGNING_KEY_ID: 'test',
	WEB_ORDERS_URL: 'https://pesan.example.test',
	WEB_ORDERS_TOKEN: TOKEN
};
export const platform = { env } as unknown as App.Platform;

/** Situs pesan palsu: menyimpan pesanan dan status, menerapkan aturan perpindahan sederhana. */
export function fakeWeb(initial: Array<Record<string, unknown>>) {
	const orders = new Map(initial.map((order) => [String(order.id), { ...order }]));
	const calls: string[] = [];
	const order = ['AWAITING_CASHIER', 'CONFIRMED', 'PREPARING', 'READY'];
	let down = false;
	const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
		if (down) throw new Error('jaringan mati');
		const headers = init?.headers as Record<string, string>;
		if (headers.authorization !== `Bearer ${TOKEN}`) return new Response('{}', { status: 401 });
		const url = new URL(input);
		if (url.pathname === '/api/pos/orders') {
			const waiting = [...orders.values()].filter(
				(o) =>
					o.state === 'AWAITING_CASHIER' || o.state === 'PAID' || o.state === 'PENDING_APPROVAL'
			);
			const reconcile = [...orders.values()]
				.filter((o) => o.state === 'CONFIRMED' || o.state === 'PREPARING')
				.map(({ id, outletId, state }) => ({ id, outletId, state }));
			return Response.json({
				outletId: url.searchParams.get('outlet'),
				orders: waiting,
				reconcile
			});
		}
		const match = /\/api\/pos\/orders\/([^/]+)\/state$/.exec(url.pathname);
		if (match) {
			const body = JSON.parse(String(init?.body)) as {
				outletId: string;
				to: string;
				queueNumber?: number;
			};
			const target = orders.get(match[1]);
			if (!target || body.outletId !== target.outletId) return new Response('{}', { status: 404 });
			calls.push(`${match[1]}:${body.to}`);
			const from = String(target.state);
			if (body.to === 'APPROVED' || body.to === 'REJECTED') {
				if (from !== 'PENDING_APPROVAL') return new Response('{}', { status: 409 });
				target.state = body.to === 'APPROVED' ? 'AWAITING_PAYMENT' : 'CANCELLED';
				return Response.json({ ok: true });
			}
			const legal =
				body.to === 'CANCELLED'
					? from === 'AWAITING_CASHIER'
					: from === 'PAID'
						? body.to === 'CONFIRMED'
						: order.indexOf(body.to) === order.indexOf(from) + 1;
			if (!legal) {
				if (
					order.indexOf(body.to) > 0 &&
					order.indexOf(from) >= order.indexOf(body.to) &&
					(body.queueNumber === undefined || target.queueNumber === body.queueNumber)
				)
					return Response.json({ ok: true });
				return new Response('{}', { status: 409 });
			}
			target.state = body.to;
			if (body.to === 'CONFIRMED') target.queueNumber = body.queueNumber;
			return Response.json({ ok: true });
		}
		return new Response('{}', { status: 404 });
	};
	return { fetchImpl, orders, calls, setDown: (value: boolean) => (down = value) };
}

export function webOrder(id: string, overrides: Record<string, unknown> = {}) {
	return {
		id,
		outletId: 'juanda',
		state: 'AWAITING_CASHIER',
		name: 'Haura',
		pickupNote: 'jam 3',
		note: null,
		total: 15000,
		uniqueCode: 37,
		payTotal: 15037,
		createdAt: 1,
		items: [
			{
				menuItemId: 'm1',
				name: 'Jus Web',
				qty: 1,
				unitPrice: 15000,
				size: 'REG',
				sweet: 'LESS',
				ice: 'NONE'
			}
		],
		...overrides
	};
}

export function groupOrder(id: string) {
	const order = webOrder(id);
	return {
		...order,
		state: 'PENDING_APPROVAL',
		uniqueCode: 0,
		payTotal: order.total,
		pickupNote: '18 Desember 2026, 15.00 WITA',
		group: { whatsapp: '6281234567890', pickupAt: 1797577200000 },
		items: order.items.map((item) => ({ ...item, posProductId: 'p-web' }))
	};
}

export function outletOrder(id: string) {
	const order = webOrder(id);
	return {
		...order,
		channel: 'KIOSK',
		uniqueCode: 0,
		payTotal: order.total,
		items: order.items.map((item) => ({ ...item, posProductId: 'p-web' }))
	};
}
