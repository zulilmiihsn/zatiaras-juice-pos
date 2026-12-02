import bcrypt from 'bcryptjs';
import type { BranchContext } from '../branchResolver';
import { auditDataChange, getRawDb } from '../dataApiHelpers';
import { validateNewPin } from '../pinHash';
import { consumeRateLimit } from '../rateLimit';
import { DomainError } from '../domainError';
import type { StoreShiftControl } from '$lib/types/store';

const shiftIdPattern = /^[\w-]{1,128}$/;
const unavailable = () =>
	new DomainError(
		503,
		'Koordinator shift belum dapat mengonfirmasi hasil. Muat ulang status sebelum mencoba lagi.'
	);

async function hasKioskFence(platform: App.Platform | undefined, branch: BranchContext) {
	return Boolean(
		await getRawDb(platform, branch)
			.prepare('SELECT 1 FROM kiosk_shift_cutover WHERE cabang_id = ? LIMIT 1')
			.bind(branch)
			.first()
	);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function requestCoordinator(
	platform: App.Platform | undefined,
	branch: BranchContext,
	action: 'status' | 'open' | 'close' | 'pin-reset',
	fields: Record<string, unknown> = {}
) {
	const hub = platform?.env.REALTIME_HUB;
	if (!hub) throw unavailable();
	try {
		const response = await hub.get(hub.idFromName(`cashier:${branch}`)).fetch(
			new Request(`https://cashier.internal/owner/shift-${action}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ branch, ...fields }),
				signal: AbortSignal.timeout(8000)
			})
		);
		if (response.ok) {
			const value: unknown = await response.json();
			if (isObject(value)) return value;
		}
	} catch {
		// A lost response does not mean the shift operation did not commit.
	}
	throw unavailable();
}

const isNonNegativeInteger = (value: unknown): value is number =>
	typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export async function getOwnerShiftControl(
	platform: App.Platform | undefined,
	branch: BranchContext
): Promise<StoreShiftControl> {
	if (!(await hasKioskFence(platform, branch))) return { source: 'd1' };
	const { shift, pinRequired } = await requestCoordinator(platform, branch, 'status');
	if (!isObject(shift) || typeof pinRequired !== 'boolean') throw unavailable();
	const { state, id, openingCash, salesSummary } = shift;
	if (state === 'closed' || state === 'uninitialized' || state === 'policy-blocked')
		return { source: 'kiosk', pinRequired, shift: { state } };
	if (
		state !== 'open' ||
		typeof id !== 'string' ||
		!shiftIdPattern.test(id) ||
		!isNonNegativeInteger(openingCash) ||
		!isObject(salesSummary)
	)
		throw unavailable();
	const { cashSales, nonCashSales, expectedCash, saleCount } = salesSummary;
	if (
		!isNonNegativeInteger(cashSales) ||
		!isNonNegativeInteger(nonCashSales) ||
		!isNonNegativeInteger(expectedCash) ||
		!isNonNegativeInteger(saleCount) ||
		!Number.isSafeInteger(cashSales + nonCashSales) ||
		expectedCash !== openingCash + cashSales
	)
		throw unavailable();
	return {
		source: 'kiosk',
		pinRequired,
		shift: {
			state,
			id,
			openingCash,
			salesSummary: { cashSales, nonCashSales, expectedCash, saleCount }
		}
	};
}

export async function recoverOwnerShiftPin(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: NonNullable<App.Locals['authSession']>,
	input: unknown
) {
	if (
		!isObject(input) ||
		typeof input.password !== 'string' ||
		!input.password.trim() ||
		input.password.length > 256
	)
		throw new DomainError(400, 'Masukkan password akun pemilik.');
	const validation = validateNewPin(input.newPin);
	if (validation) throw new DomainError(400, validation);
	if (!(await hasKioskFence(platform, branch)))
		throw new DomainError(
			409,
			'Reset PIN buka/tutup toko hanya tersedia untuk cabang yang memakai sistem kasir baru.'
		);

	const db = getRawDb(platform, branch);
	const budget = await consumeRateLimit(
		db,
		branch,
		`shift-pin-reset:user:${session.userId}`,
		5,
		15 * 60_000,
		platform
	);
	if (!budget.available) throw new DomainError(503, 'Verifikasi pemilik sementara tidak tersedia.');
	if (!budget.allowed) throw new DomainError(429, 'Terlalu banyak percobaan. Coba lagi nanti.');

	const owner = await db
		.prepare('SELECT password FROM profil WHERE cabang_id = ? AND id = ? AND role = ? LIMIT 1')
		.bind(branch, session.userId, 'pemilik')
		.first<{ password: string }>();
	if (!owner || !(await bcrypt.compare(input.password.trim(), owner.password)))
		throw new DomainError(403, 'Password akun pemilik tidak cocok.');

	const { status } = await requestCoordinator(platform, branch, 'pin-reset', {
		actorId: session.userId,
		newPin: input.newPin
	});
	if (status === 'conflict')
		throw new DomainError(409, 'PIN buka/tutup toko tidak aktif atau status cabang berubah.');
	if (status !== 'reset') throw unavailable();
	await auditDataChange(db, branch, session, 'sesi_toko', 'shift_pin_reset', null).catch(
		() => undefined
	);
	return { ok: true };
}

export async function changeOwnerKioskShift(
	platform: App.Platform | undefined,
	branch: BranchContext,
	actorId: string,
	action: 'open' | 'close',
	input: unknown
) {
	if (!(await hasKioskFence(platform, branch)))
		throw new DomainError(409, 'Pengelola shift berubah. Muat ulang status toko.');
	if (!isObject(input) || typeof input.id !== 'string' || !shiftIdPattern.test(input.id))
		throw new DomainError(400, 'ID shift tidak valid.');
	if (action === 'open' && !isNonNegativeInteger(input.openingCash))
		throw new DomainError(400, 'Modal awal tidak valid.');
	if (input.pin !== undefined && (typeof input.pin !== 'string' || !/^\d{4}$/.test(input.pin)))
		throw new DomainError(400, 'PIN toko harus 4 digit.');
	const { status } = await requestCoordinator(platform, branch, action, {
		actorId,
		id: input.id,
		pin: input.pin,
		...(action === 'open' ? { openingCash: input.openingCash } : {})
	});
	if (status === 'policy-blocked')
		throw new DomainError(
			403,
			'Izin shift belum terverifikasi. Periksa PIN toko atau muat ulang status.'
		);
	if (status === 'conflict' || status === 'uninitialized')
		throw new DomainError(409, 'Status shift berubah atau belum siap. Muat ulang status toko.');
	if (
		status === 'replayed' ||
		(action === 'close' ? status === 'closed' : status === 'opened' || status === 'already-open')
	)
		return { ok: true, status };
	throw unavailable();
}
