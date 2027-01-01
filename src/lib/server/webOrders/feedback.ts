import type { CustomerFeedback } from '$lib/types/customerFeedback';
import type { BranchContext } from '../branchResolver';
import { authHeaders, REQUEST_TIMEOUT_MS, WEB_ORDER_ID } from './client';
import { WebOrderError } from './types';
import { requireSetup } from './webOrderSync';

const FEEDBACK_ID = /^[0-9a-f-]{36}$/;

/** Satu masukan dari situs pesan. Bentuk yang tidak sah dibuang, bukan ditebak. */
function parseFeedback(raw: unknown): CustomerFeedback | null {
	if (typeof raw !== 'object' || raw === null) return null;
	const { id, topic, note, orderId, whatsapp, createdAt, done } = raw as Record<string, unknown>;
	if (typeof id !== 'string' || !FEEDBACK_ID.test(id)) return null;
	if (typeof topic !== 'string' || typeof note !== 'string' || !note || note.length > 1000)
		return null;
	if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt <= 0)
		return null;
	return {
		id,
		topic,
		note,
		orderId: typeof orderId === 'string' && WEB_ORDER_ID.test(orderId) ? orderId : null,
		whatsapp: typeof whatsapp === 'string' && /^628\d{7,12}$/.test(whatsapp) ? whatsapp : null,
		createdAt,
		done: done === true
	};
}

async function request(url: string, init: RequestInit) {
	try {
		return await fetch(url, {
			...init,
			redirect: 'manual',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		});
	} catch (error) {
		console.warn('[web-orders] gagal menghubungi situs pesan untuk masukan', error);
		throw new WebOrderError(502, 'Situs pesan tidak merespons');
	}
}

export async function listCustomerFeedback(
	platform: App.Platform | undefined,
	branch: BranchContext
): Promise<CustomerFeedback[]> {
	const { config, outletId } = requireSetup(platform, branch);
	const response = await request(
		`${config.baseUrl}/api/pos/feedback?outlet=${encodeURIComponent(outletId)}`,
		{ headers: authHeaders(config) }
	);
	const payload = response.ok
		? ((await response.json().catch(() => null)) as { outletId?: unknown; items?: unknown } | null)
		: null;
	if (payload?.outletId !== outletId || !Array.isArray(payload.items))
		throw new WebOrderError(502, 'Masukan pelanggan belum bisa dimuat');
	return payload.items
		.slice(0, 100)
		.map(parseFeedback)
		.filter((item): item is CustomerFeedback => item !== null);
}

export async function finishCustomerFeedback(
	platform: App.Platform | undefined,
	branch: BranchContext,
	id: string
): Promise<void> {
	if (!FEEDBACK_ID.test(id)) throw new WebOrderError(400, 'Masukan tidak valid');
	const { config, outletId } = requireSetup(platform, branch);
	const response = await request(
		`${config.baseUrl}/api/pos/feedback/${id}/done?outlet=${encodeURIComponent(outletId)}`,
		{ method: 'POST', headers: authHeaders(config) }
	);
	if (response.status === 404) throw new WebOrderError(404, 'Masukan sudah tidak ada');
	if (!response.ok) throw new WebOrderError(502, 'Masukan belum bisa ditandai selesai');
}
