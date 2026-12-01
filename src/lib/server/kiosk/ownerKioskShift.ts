import type { BranchContext } from '../branchResolver';
import { getRawDb } from '../dataApiHelpers';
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
	action: 'status' | 'open' | 'close',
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
