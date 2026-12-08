import type { Cookies } from '@sveltejs/kit';
import { DomainError } from '../domainError';
import { getPageUnlockExpiresAt } from '../pageAccess';
import type { AuthSession } from '../sessionStore';
import { closeKioskShift, openKioskShift, type parseKioskSession } from './kioskSession';

import { isNonNegativeInteger, shiftIdPattern } from './kioskShiftStatus';

type Scope = NonNullable<ReturnType<typeof parseKioskSession>>;

export async function changeCashierShift(
	platform: App.Platform | undefined,
	cookies: Pick<Cookies, 'get'>,
	scope: Scope,
	body: unknown,
	webSession?: AuthSession | null
) {
	if (!body || typeof body !== 'object' || Array.isArray(body))
		throw new DomainError(400, 'Periksa data shift.');
	const { action, id, openingCash, confirm, pin, expectedBranch, expectedUserId } = body as Record<
		string,
		unknown
	>;
	if (
		expectedBranch !== scope.branch ||
		typeof expectedUserId !== 'string' ||
		!expectedUserId ||
		expectedUserId.length > 128
	)
		throw new DomainError(409, 'Identitas kasir sudah berubah.');
	if (action !== 'open' && action !== 'close')
		throw new DomainError(400, 'Aksi shift tidak valid.');
	if (typeof id !== 'string' || !shiftIdPattern.test(id))
		throw new DomainError(400, 'Permintaan shift tidak valid.');
	// Hindari dobel PIN: bila kasir sudah lolos verifikasi PIN modal web pada sesi yang sama,
	// server meneruskan status terverifikasi ke koordinator.
	const pinVerifiedByWebSession = Boolean(
		pin === undefined &&
		webSession &&
		webSession.role === 'kasir' &&
		webSession.branch === scope.branch &&
		webSession.userId === expectedUserId &&
		getPageUnlockExpiresAt(webSession, ['beranda']) > 0
	);
	let result: Awaited<ReturnType<typeof openKioskShift>>;
	if (action === 'open') {
		if (!isNonNegativeInteger(openingCash))
			throw new DomainError(400, 'Periksa nominal modal awal.');
		result = await openKioskShift(
			platform,
			cookies,
			scope,
			id,
			openingCash,
			pin,
			expectedUserId,
			pinVerifiedByWebSession
		);
	} else {
		if (confirm !== true) throw new DomainError(400, 'Konfirmasi penutupan shift diperlukan.');
		result = await closeKioskShift(
			platform,
			cookies,
			scope,
			id,
			pin,
			expectedUserId,
			pinVerifiedByWebSession
		);
	}
	if (!result || result.ok === false) throw new DomainError(401, 'Sesi kasir telah berubah.');
	if (result.status === 'policy-blocked')
		throw new DomainError(
			403,
			`PIN ${action === 'open' ? 'buka' : 'tutup'} toko belum terverifikasi. Periksa PIN atau coba lagi nanti.`
		);
	if (result.status === 'archiving')
		throw new DomainError(409, 'Arsip cabang sedang berjalan. Tunggu sebelum membuka toko.');
	if (result.status === 'reconciling')
		throw new DomainError(
			409,
			'Rekonsiliasi stok belum selesai. Periksa kembali sebelum membuka toko.'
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
