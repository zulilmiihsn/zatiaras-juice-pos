import type { Cookies } from '@sveltejs/kit';
import { DomainError } from '../domainError';
import { closeKioskShift, openKioskShift, type parseKioskSession } from './kioskSession';

const shiftId = /^[-\w]{1,128}$/;

type Scope = NonNullable<ReturnType<typeof parseKioskSession>>;

export async function changeCashierShift(
	platform: App.Platform | undefined,
	cookies: Pick<Cookies, 'get'>,
	scope: Scope,
	body: unknown,
	legacy = false
) {
	if (!body || typeof body !== 'object' || Array.isArray(body))
		throw new DomainError(400, 'Periksa data shift.');
	const { action, id, openingCash, confirm, pin, expectedBranch, expectedUserId } = body as Record<
		string,
		unknown
	>;
	const unscopedLegacy = legacy && expectedBranch == null && expectedUserId == null;
	let actor: string | undefined;
	if (!unscopedLegacy) {
		if (
			expectedBranch !== scope.branch ||
			typeof expectedUserId !== 'string' ||
			!expectedUserId ||
			expectedUserId.length > 128
		)
			throw new DomainError(409, 'Identitas kasir sudah berubah.');
		actor = expectedUserId;
	}
	if (action !== 'open' && action !== 'close')
		throw new DomainError(400, 'Aksi shift tidak valid.');
	if (typeof id !== 'string' || !shiftId.test(id))
		throw new DomainError(400, 'Permintaan shift tidak valid.');
	let result: Awaited<ReturnType<typeof openKioskShift>>;
	if (action === 'open') {
		if (typeof openingCash !== 'number' || !Number.isSafeInteger(openingCash) || openingCash < 0)
			throw new DomainError(400, 'Periksa nominal modal awal.');
		result = await openKioskShift(platform, cookies, scope, id, openingCash, pin, actor);
	} else {
		if (confirm !== true) throw new DomainError(400, 'Konfirmasi penutupan shift diperlukan.');
		result = await closeKioskShift(platform, cookies, scope, id, pin, actor);
	}
	if (!result || result.ok === false) throw new DomainError(401, 'Sesi kasir telah berubah.');
	if (result.status === 'policy-blocked')
		throw new DomainError(
			403,
			`PIN ${action === 'open' ? 'buka' : 'tutup'} toko belum terverifikasi. Periksa PIN atau coba lagi nanti.`
		);
	if (result.status === 'conflict')
		throw new DomainError(
			409,
			action === 'open'
				? 'Modal berbeda dengan pembukaan sebelumnya. Tidak ada perubahan.'
				: 'Shift aktif sudah berubah. Periksa status kios.'
		);
	if (result.status === 'replayed')
		return {
			message:
				action === 'open'
					? 'Permintaan buka shift sudah diproses sebelumnya. Cek status kios.'
					: 'Shift itu sudah ditutup sebelumnya.'
		};
	if (
		(action === 'open' && ['opened', 'already-open'].includes(String(result.status))) ||
		(action === 'close' && result.status === 'closed')
	)
		return {
			message:
				action === 'open'
					? `Pembukaan shift terkonfirmasi. Modal awal Rp${Number(openingCash).toLocaleString('id-ID')}.`
					: 'Shift ditutup. Laporan pusat belum disinkronkan.'
		};
	throw new DomainError(
		503,
		'Status toko belum terkonfirmasi. Periksa status sebelum mencoba lagi.'
	);
}
