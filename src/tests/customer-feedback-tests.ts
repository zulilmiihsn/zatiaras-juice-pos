import assert from 'node:assert/strict';
import { GET } from '../routes/api/masukan/+server';
import { POST } from '../routes/api/masukan/[id]/selesai/+server';
import { TOKEN, close, env, kasirSession, platform, session } from './helpers/webOrderFixture';

const ID = '3f0c1f5e-7d0b-4c0e-9a51-0f6f3a1d2b4c';
const item = {
	id: ID,
	topic: 'Rasa',
	note: 'Kurang manis',
	orderId: 'ZT-ABC234',
	whatsapp: '6281234567890',
	createdAt: 1798775719704,
	done: false
};
const event = (role: typeof session, id = ID) =>
	({
		platform,
		params: { id },
		locals: { authSession: { ...role, branch: 'samarinda' } }
	}) as never;

const realFetch = globalThis.fetch;
const calls: [string, RequestInit?][] = [];
let reply = () => Response.json({ outletId: 'juanda', items: [item] });
globalThis.fetch = (async (url: string, init?: RequestInit) => {
	calls.push([url, init]);
	return reply();
}) as typeof fetch;

try {
	// Kasir tidak boleh membaca atau menutup masukan, dan situs pesan tidak ikut dihubungi.
	await assert.rejects(async () => GET(event(kasirSession)), { status: 403 });
	await assert.rejects(async () => POST(event(kasirSession)), { status: 403 });
	assert.equal(calls.length, 0);

	// Pemilik membaca outlet cabangnya sendiri dengan token antarserver.
	const response = await GET(event(session));
	assert.equal(response.headers.get('cache-control'), 'no-store');
	assert.deepEqual(await response.json(), { data: [item] });
	assert.equal(calls[0][0], env.WEB_ORDERS_URL + '/api/pos/feedback?outlet=juanda');
	assert.equal(new Headers(calls[0][1]?.headers).get('authorization'), 'Bearer ' + TOKEN);
	assert.equal(calls[0][1]?.redirect, 'manual');

	// Isi rusak dibuang; nomor dan kode yang tidak sah tidak diteruskan ke tautan.
	reply = () =>
		Response.json({
			outletId: 'juanda',
			items: [{ ...item, id: '../x' }, null, { ...item, whatsapp: 'javascript:1', orderId: 'x' }]
		});
	assert.deepEqual(await (await GET(event(session))).json(), {
		data: [{ ...item, whatsapp: null, orderId: null }]
	});
	reply = () => Response.json({ outletId: 'kutilang', items: [item] });
	await assert.rejects(async () => GET(event(session)), { status: 502 });

	calls.length = 0;
	reply = () => Response.json({ ok: true });
	assert.equal((await POST(event(session))).status, 200);
	assert.equal(calls[0][0], `${env.WEB_ORDERS_URL}/api/pos/feedback/${ID}/done?outlet=juanda`);
	assert.equal(calls[0][1]?.method, 'POST');
	await assert.rejects(async () => POST(event(session, '../orders')), { status: 400 });
	assert.equal(calls.length, 1);
	reply = () => Response.json({}, { status: 404 });
	await assert.rejects(async () => POST(event(session)), { status: 404 });
	console.log('customer-feedback-tests: masukan pelanggan lulus');
} finally {
	globalThis.fetch = realFetch;
	await close();
}
process.exit(0);
