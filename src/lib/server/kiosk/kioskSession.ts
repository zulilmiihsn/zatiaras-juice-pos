import { normalizeBranch, type BranchId } from '../branchResolver';
import type { Cookies } from '@sveltejs/kit';
import { MS_PER_HOUR } from '$lib/constants/time';
import type { Product } from '$lib/types/product';
import { parseSessionBranch } from '../authSessionReader';
import { SESSION_COOKIE } from '../sessionStore';
import { decodeKioskShift } from './kioskShiftStatus';

export interface KioskOfflineCashGrant {
	branch: BranchId;
	userId: string;
	shiftId: string;
	issuedAt: number;
	expiresAt: number;
	catalogExpiresAt: number;
}

const MAX_OFFLINE_CASH_GRANT_MS = 24 * MS_PER_HOUR;

function decodeOfflineCashGrant(
	value: unknown,
	branch: BranchId,
	userId: string,
	shiftStatus: ReturnType<typeof decodeKioskShift> | { state: 'unknown' },
	catalogExpiresAt: number | null
): KioskOfflineCashGrant | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (!value || typeof value !== 'object' || shiftStatus?.state !== 'open' || !catalogExpiresAt)
		return null;
	const grant = value as Record<string, unknown>;
	if (
		grant.branch !== branch ||
		grant.userId !== userId ||
		grant.shiftId !== shiftStatus.id ||
		typeof grant.issuedAt !== 'number' ||
		!Number.isSafeInteger(grant.issuedAt) ||
		grant.issuedAt <= 0 ||
		typeof grant.expiresAt !== 'number' ||
		!Number.isSafeInteger(grant.expiresAt) ||
		grant.expiresAt <= grant.issuedAt ||
		grant.expiresAt - grant.issuedAt > MAX_OFFLINE_CASH_GRANT_MS ||
		grant.catalogExpiresAt !== catalogExpiresAt ||
		grant.expiresAt > catalogExpiresAt
	)
		return null;
	return {
		branch,
		userId,
		shiftId: shiftStatus.id,
		issuedAt: grant.issuedAt,
		expiresAt: grant.expiresAt,
		catalogExpiresAt
	};
}

export const CASHIER_SESSION_COOKIE = 'zatiaras_pos_sid';

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
export function parseKioskSession(id: string | undefined) {
	const parts = id?.split(':');
	if (parts?.length !== 3 || parts[0] !== 'operasional' || !uuid.test(parts[2])) return null;
	try {
		return { branch: normalizeBranch(parts[1]), sid: parts[2] };
	} catch {
		return null;
	}
}

/** The cashier capability can accompany a same-branch web session, but never grants web access. */
export function getCashierScope(cookies: Pick<Cookies, 'get'>, quotaFallback = false) {
	const main = cookies.get(SESSION_COOKIE);
	const kiosk = parseKioskSession(main);
	if (kiosk) return { ...kiosk, pairedWebSession: false };
	const branch = parseSessionBranch(main);
	if (
		!branch ||
		!main ||
		!uuid.test(main.slice(branch.length + 1)) ||
		!cookies.get('zatiaras_kiosk_' + branch)
	)
		return null;
	if (quotaFallback) {
		const legacy = parseKioskSession(cookies.get(CASHIER_SESSION_COOKIE));
		if (legacy?.branch === branch) return { ...legacy, pairedWebSession: true };
	}
	return { branch, sid: 'web:' + main, pairedWebSession: true };
}

export async function bindWebCashier(
	platform: App.Platform | undefined,
	cookies: Pick<Cookies, 'get'>,
	session: { id: string; branch?: string; userId: string; role: string; expiresAt: number }
) {
	const branch = parseSessionBranch(session.id);
	if (
		!branch ||
		branch !== session.branch ||
		!['kasir', 'pemilik'].includes(session.role) ||
		session.expiresAt <= Date.now()
	)
		return false;
	const result = await requestDevice(platform, branch, cookies, 'bind-web', {
		sid: 'web:' + session.id,
		userId: session.userId,
		expiresAt: session.expiresAt
	});
	return result?.ok === true;
}

async function requestDevice(
	platform: App.Platform | undefined,
	branch: BranchId,
	cookies: Pick<Cookies, 'get'>,
	action:
		'login' | 'bind-web' | 'session' | 'logout' | 'shift-open' | 'shift-close' | 'sale' | 'review',
	fields: Record<string, unknown>
) {
	const token = cookies.get('zatiaras_kiosk_' + branch);
	if (!token || !uuid.test(token)) return null;
	const hub = platform?.env.REALTIME_HUB;
	if (!hub) throw new Error('Layanan kios tidak tersedia');
	const res = await hub.get(hub.idFromName('cashier:' + branch)).fetch(
		new Request('https://cashier.internal/device/' + action, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ...fields, token, branch })
		})
	);
	if (res.status === 401) return null;
	if (!res.ok) throw new Error('Layanan kios tidak tersedia');
	return (await res.json()) as Record<string, unknown>;
}

export async function openKioskSession(
	platform: App.Platform | undefined,
	cookies: Pick<Cookies, 'get'>,
	body: unknown
) {
	if (
		!body ||
		typeof body !== 'object' ||
		!('branch' in body) ||
		!('username' in body) ||
		typeof body.username !== 'string' ||
		!('password' in body) ||
		typeof body.password !== 'string'
	)
		return null;
	const branch = normalizeBranch(body.branch);
	const result = await requestDevice(platform, branch, cookies, 'login', {
		username: body.username,
		password: body.password
	});
	if (
		result?.ok !== true ||
		typeof result.sid !== 'string' ||
		!uuid.test(result.sid) ||
		typeof result.expiresAt !== 'number' ||
		result.expiresAt <= Date.now()
	)
		return null;
	return { id: `operasional:${branch}:${result.sid}`, expiresAt: result.expiresAt };
}

export async function readKioskSession(
	platform: App.Platform | undefined,
	cookies: Pick<Cookies, 'get'>,
	session: NonNullable<ReturnType<typeof parseKioskSession>>,
	statusOnly = false
) {
	const data = await requestDevice(platform, session.branch, cookies, 'session', {
		sid: session.sid,
		statusOnly
	});
	if (
		data?.ok !== true ||
		data.scope !== 'operasional' ||
		typeof data.username !== 'string' ||
		typeof data.userId !== 'string' ||
		typeof data.expiresAt !== 'number' ||
		data.expiresAt <= Date.now()
	)
		return null;
	const shiftStatus = decodeKioskShift(data.shiftStatus) ?? { state: 'unknown' as const };
	const catalogExpiresAt =
		typeof data.catalogExpiresAt === 'number' && Number.isSafeInteger(data.catalogExpiresAt)
			? data.catalogExpiresAt
			: null;
	const offlineCashGrant = decodeOfflineCashGrant(
		data.offlineCashGrant,
		session.branch,
		data.userId,
		shiftStatus,
		catalogExpiresAt
	);
	return {
		username: data.username,
		userId: data.userId,
		branch: session.branch,
		expiresAt: data.expiresAt,
		scope: 'operasional' as const,
		shiftStatus,
		products: decodeKioskProducts(data.products),
		catalogExpiresAt,
		pinRequired: data.pinRequired === true,
		...(offlineCashGrant !== undefined ? { offlineCashGrant } : {})
	};
}
function decodeKioskProducts(value: unknown) {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item: unknown) => {
		if (
			!item ||
			typeof item !== 'object' ||
			!('id' in item) ||
			typeof item.id !== 'string' ||
			!('nama' in item) ||
			typeof item.nama !== 'string' ||
			!('harga' in item) ||
			typeof item.harga !== 'number' ||
			!Number.isSafeInteger(item.harga) ||
			item.harga <= 0
		)
			return [];
		const jumbo =
			'hargaJumbo' in item &&
			typeof item.hargaJumbo === 'number' &&
			Number.isSafeInteger(item.hargaJumbo) &&
			item.hargaJumbo > 0
				? item.hargaJumbo
				: null;
		const addOns =
			'addOns' in item && Array.isArray(item.addOns)
				? item.addOns.flatMap((extra: unknown) => {
						if (
							!extra ||
							typeof extra !== 'object' ||
							!('id' in extra) ||
							typeof extra.id !== 'string' ||
							!('nama' in extra) ||
							typeof extra.nama !== 'string' ||
							!('harga' in extra) ||
							typeof extra.harga !== 'number' ||
							!Number.isSafeInteger(extra.harga) ||
							extra.harga < 0
						)
							return [];
						return [{ id: extra.id, nama: extra.nama, harga: extra.harga }];
					})
				: [];
		const tipe: Product['tipe'] =
			'tipe' in item && (item.tipe === 'makanan' || item.tipe === 'snack')
				? item.tipe
				: ('minuman' as const);
		const category = 'category' in item ? item.category : null;
		return [
			{
				id: item.id,
				nama: item.nama,
				harga: item.harga,
				hargaJumbo: jumbo,
				addOns,
				tipe,
				gambar: 'gambar' in item && typeof item.gambar === 'string' ? item.gambar : undefined,
				deskripsi:
					'deskripsi' in item && typeof item.deskripsi === 'string' ? item.deskripsi : undefined,
				category:
					category &&
					typeof category === 'object' &&
					'id' in category &&
					'nama' in category &&
					(typeof category.id === 'string' || typeof category.id === 'number') &&
					typeof category.nama === 'string'
						? { id: category.id, nama: category.nama }
						: null
			}
		];
	});
}

export async function submitKioskSale(
	platform: App.Platform | undefined,
	cookies: Pick<Cookies, 'get'>,
	session: NonNullable<ReturnType<typeof parseKioskSession>>,
	fields: {
		id: string;
		shiftId: string;
		expectedUserId?: string;
		prepared?: boolean;
		offlineLedger?: boolean;
		customerName?: string;
		lines: Array<{
			productId?: string;
			customName?: string;
			qty: number;
			unitPrice: number;
			portion: string;
			addOnIds: string[];
			gula?: string;
			es?: string;
			catatan?: string;
		}>;
		cash: number;
		payment: string;
	}
) {
	return requestDevice(platform, session.branch, cookies, 'sale', { ...fields, sid: session.sid });
}

/** Read-only lookup of one exact sale or Catat entry in the branch journal. */
export async function readKioskReview(
	platform: App.Platform | undefined,
	cookies: Pick<Cookies, 'get'>,
	session: NonNullable<ReturnType<typeof parseKioskSession>>,
	fields: Record<string, unknown>
) {
	return requestDevice(platform, session.branch, cookies, 'review', {
		...fields,
		sid: session.sid
	});
}

export async function openKioskShift(
	platform: App.Platform | undefined,
	cookies: Pick<Cookies, 'get'>,
	session: NonNullable<ReturnType<typeof parseKioskSession>>,
	id: string,
	openingCash: number,
	pin: unknown,
	expectedUserId?: string,
	pinVerifiedByWebSession = false
) {
	return requestDevice(platform, session.branch, cookies, 'shift-open', {
		sid: session.sid,
		id,
		openingCash,
		pin,
		expectedUserId,
		...(pinVerifiedByWebSession ? { pinVerifiedByWebSession: true } : {})
	});
}
export async function closeKioskShift(
	platform: App.Platform | undefined,
	cookies: Pick<Cookies, 'get'>,
	session: NonNullable<ReturnType<typeof parseKioskSession>>,
	id: string,
	pin: unknown,
	expectedUserId?: string,
	pinVerifiedByWebSession = false
) {
	return requestDevice(platform, session.branch, cookies, 'shift-close', {
		sid: session.sid,
		id,
		pin,
		expectedUserId,
		...(pinVerifiedByWebSession ? { pinVerifiedByWebSession: true } : {})
	});
}

export async function closeKioskSession(
	platform: App.Platform | undefined,
	cookies: Pick<Cookies, 'get'>,
	session: NonNullable<ReturnType<typeof parseKioskSession>>
) {
	await requestDevice(platform, session.branch, cookies, 'logout', { sid: session.sid });
}
