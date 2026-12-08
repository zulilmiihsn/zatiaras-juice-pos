import bcrypt from 'bcryptjs';
import type { BranchContext } from '$lib/server/branchResolver';
import { getRawDb } from '$lib/server/dataApiHelpers';
import { consumeRateLimit } from '$lib/server/rateLimit';
import { hashPin, validateNewPin, verifyPinHash } from '$lib/server/pinHash';
import { constantTimeEqual } from '$lib/server/secureCompare';
import { appendAuditLog } from '$lib/server/auditLog';
import { grantSessionPageUnlock, revokeBranchPageUnlocks } from '$lib/server/sessionStore';
import { isProtectedPage, PROTECTED_PAGES } from '$lib/server/pageAccess';
import { DomainError } from '$lib/server/domainError';
import { syncOwnerKioskShiftPin } from '$lib/server/kiosk/ownerKioskShift';

export type SessionUser = App.Locals['authSession'];

const PIN_WINDOW_MS = 5 * 60 * 1000;
const PIN_MAX_ATTEMPTS = 10;
// Batas per sesi saja bisa dilewati dengan login ulang (sesi baru, kuota baru).
// Batas per akun membuat tebak 10.000 PIN butuh ratusan jam, bukan sekitar satu jam.
const PIN_USER_WINDOW_MS = 60 * 60 * 1000;
const PIN_USER_MAX_ATTEMPTS = 20;
const UNLOCK_TTL_MS = 60_000;
const PIN_CHANGE_WINDOW_MS = 15 * 60 * 1000;
const PIN_CHANGE_MAX_ATTEMPTS = 5;

type PinRow = {
	id: string;
	pin: string | null;
	pin_hash: string | null;
};

type PinVerifyResult =
	| { ok: true; expiresAt: number }
	| { ok: false; message: string; status: number; retryAfterSeconds?: number };

/**
 * Verifikasi PIN kasir untuk buka halaman terkunci. Hasil non-ok dikembalikan
 * sebagai data (bukan throw) agar route memetakan status HTTP persis sama.
 */
export async function verifyPinForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: NonNullable<SessionUser>,
	pin: string,
	page: unknown
): Promise<PinVerifyResult> {
	if (!/^\d{4}$/.test(pin) || !isProtectedPage(page)) {
		throw new DomainError(400, 'PIN atau halaman tidak valid');
	}

	const rawDb = getRawDb(platform, branch);
	const rateLimit = await consumeRateLimit(
		rawDb,
		branch,
		`pin:session:${session.id}`,
		PIN_MAX_ATTEMPTS,
		PIN_WINDOW_MS,
		platform
	);
	const userLimit = rateLimit.allowed
		? await consumeRateLimit(
				rawDb,
				branch,
				`pin:user:${session.userId}`,
				PIN_USER_MAX_ATTEMPTS,
				PIN_USER_WINDOW_MS,
				platform
			)
		: rateLimit;
	if (!rateLimit.available || !userLimit.available) {
		return {
			ok: false,
			message: 'Verifikasi PIN sementara tidak tersedia',
			status: 503,
			retryAfterSeconds: 5
		};
	}
	if (!rateLimit.allowed || !userLimit.allowed) {
		return {
			ok: false,
			message: 'Terlalu banyak percobaan PIN',
			status: 429,
			retryAfterSeconds: Math.max(rateLimit.retryAfterSeconds, userLimit.retryAfterSeconds)
		};
	}

	const settings = (await rawDb
		.prepare('SELECT pin, pin_hash FROM pengaturan WHERE cabang_id = ? AND kunci IS NULL LIMIT 1')
		.bind(branch)
		.first()) as { pin?: string | null; pin_hash?: string | null } | null;
	if (!settings?.pin_hash && (!settings?.pin || settings.pin === '1234')) {
		return { ok: false, message: 'PIN belum dikonfigurasi', status: 409 };
	}

	const valid = settings.pin_hash
		? await verifyPinHash(pin, settings.pin_hash)
		: constantTimeEqual(pin, settings.pin || '');
	if (!valid) {
		// Jejak untuk pemilik bila ada yang mencoba menebak PIN.
		await appendAuditLog(rawDb, branch, {
			action: 'pin.failed',
			entityType: 'pengaturan',
			session,
			metadata: { page }
		});
		return { ok: false, message: 'PIN salah', status: 403 };
	}
	if (!settings.pin_hash && settings.pin) {
		const migratedHash = await hashPin(pin);
		await rawDb
			.prepare(
				'UPDATE pengaturan SET pin_hash = ?, pin = NULL, updated_at = ? WHERE cabang_id = ? AND kunci IS NULL'
			)
			.bind(migratedHash, new Date().toISOString(), branch)
			.run();
	}

	const expiresAt = Date.now() + UNLOCK_TTL_MS;
	await grantSessionPageUnlock(platform, session, PROTECTED_PAGES, expiresAt);
	return { ok: true, expiresAt };
}

async function enforcePinMutationLimit(
	rawDb: ReturnType<typeof getRawDb>,
	branch: BranchContext,
	platform: App.Platform | undefined,
	key: string
): Promise<void> {
	const rateLimit = await consumeRateLimit(
		rawDb,
		branch,
		key,
		PIN_CHANGE_MAX_ATTEMPTS,
		PIN_CHANGE_WINDOW_MS,
		platform
	);
	if (!rateLimit.available) {
		throw new DomainError(
			503,
			'Perubahan PIN sementara tidak tersedia',
			'RATE_LIMITER_UNAVAILABLE'
		);
	}
	if (!rateLimit.allowed) {
		throw new DomainError(
			429,
			`Terlalu banyak percobaan. Coba lagi ${rateLimit.retryAfterSeconds} detik`,
			{ code: 'RATE_LIMITED', retryAfterSeconds: rateLimit.retryAfterSeconds }
		);
	}
}

async function persistBranchPin(
	platform: App.Platform | undefined,
	rawDb: ReturnType<typeof getRawDb>,
	branch: BranchContext,
	session: NonNullable<SessionUser>,
	settingsId: string,
	newPin: string,
	auditAction: 'pin.changed' | 'pin.configured' | 'pin.reset'
) {
	// Sinkronkan koordinator kasir lebih dulu saat cabang sudah memakai fence kiosk agar
	// PIN D1 dan PIN cadangan koordinator tidak pernah berbeda bila koordinator sedang gangguan.
	await syncOwnerKioskShiftPin(platform, branch, session.userId, newPin);

	const pinHash = await hashPin(newPin);
	const updateResult = (await rawDb
		.prepare(
			`UPDATE pengaturan
			 SET pin_hash = ?, pin = NULL, updated_at = ?
			 WHERE cabang_id = ? AND id = ? AND kunci IS NULL`
		)
		.bind(pinHash, new Date().toISOString(), branch, settingsId)
		.run()) as unknown as { meta?: { changes?: number } };
	if (!Number(updateResult?.meta?.changes ?? 0)) {
		throw new DomainError(409, 'Pengaturan cabang berubah');
	}
	try {
		await revokeBranchPageUnlocks(platform, branch);
	} catch (e) {
		console.warn('[pin] revokeBranchPageUnlocks failed:', e);
	}
	try {
		await appendAuditLog(rawDb, branch, {
			action: auditAction,
			entityType: 'pengaturan',
			entityId: settingsId,
			session
		});
	} catch (e) {
		console.warn('[pin] appendAuditLog failed:', e);
	}

	return { ok: true, pinConfigured: true };
}

/**
 * Ganti PIN cabang (pemilik). Throw DomainError dengan status persis kontrak route.
 */
export async function changePinForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: NonNullable<SessionUser>,
	currentPin: string,
	newPin: string
) {
	const validationError = validateNewPin(newPin);
	if (validationError) throw new DomainError(400, validationError);

	const rawDb = getRawDb(platform, branch);
	await enforcePinMutationLimit(rawDb, branch, platform, `pin-change:session:${session.id}`);

	const settings = (await rawDb
		.prepare(
			'SELECT id, pin, pin_hash FROM pengaturan WHERE cabang_id = ? AND kunci IS NULL LIMIT 1'
		)
		.bind(branch)
		.first()) as PinRow | null;
	if (!settings) throw new DomainError(409, 'Pengaturan cabang belum tersedia');

	const hasLegacyPin = Boolean(settings.pin && settings.pin !== '1234');
	const hasConfiguredPin = Boolean(settings.pin_hash || hasLegacyPin);
	if (hasConfiguredPin) {
		if (!/^\d{4}$/.test(currentPin)) throw new DomainError(400, 'PIN lama wajib diisi');
		const currentValid = settings.pin_hash
			? await verifyPinHash(currentPin, settings.pin_hash)
			: constantTimeEqual(currentPin, settings.pin || '');
		// 400, bukan 401: sesinya sah, yang salah inputnya. Klien memetakan 401 ke
		// "sesi login berakhir", jadi PIN lama yang salah terbaca seperti sesi habis.
		if (!currentValid) throw new DomainError(400, 'PIN lama salah');
	}

	const unchanged = settings.pin_hash
		? await verifyPinHash(newPin, settings.pin_hash)
		: hasLegacyPin && constantTimeEqual(newPin, settings.pin || '');
	if (unchanged) throw new DomainError(400, 'PIN baru harus berbeda');

	return persistBranchPin(
		platform,
		rawDb,
		branch,
		session,
		String(settings.id),
		newPin,
		hasConfiguredPin ? 'pin.changed' : 'pin.configured'
	);
}

/**
 * Reset PIN cabang saat lupa PIN lama, diverifikasi dengan password akun pemilik.
 */
export async function resetPinWithOwnerPasswordForBranch(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: NonNullable<SessionUser>,
	ownerPassword: string,
	newPin: string
) {
	if (session.role !== 'pemilik') {
		throw new DomainError(403, 'Hanya pemilik yang dapat mereset PIN');
	}
	const trimmedPassword = ownerPassword.trim();
	if (!trimmedPassword || ownerPassword.length > 256) {
		throw new DomainError(400, 'Password akun pemilik wajib diisi');
	}
	const validationError = validateNewPin(newPin);
	if (validationError) throw new DomainError(400, validationError);

	const rawDb = getRawDb(platform, branch);
	await enforcePinMutationLimit(rawDb, branch, platform, `pin-reset:session:${session.id}`);
	await enforcePinMutationLimit(rawDb, branch, platform, `pin-reset:user:${session.userId}`);

	const owner = (await rawDb
		.prepare('SELECT password FROM profil WHERE cabang_id = ? AND id = ? AND role = ? LIMIT 1')
		.bind(branch, session.userId, 'pemilik')
		.first()) as { password: string } | null;
	if (!owner || !(await bcrypt.compare(trimmedPassword, owner.password))) {
		try {
			await appendAuditLog(rawDb, branch, {
				action: 'pin.reset.failed',
				entityType: 'pengaturan',
				session
			});
		} catch (e) {
			console.warn('[pin] appendAuditLog failed:', e);
		}
		// 400, bukan 401: sesi login masih sah, hanya password konfirmasi yang salah.
		throw new DomainError(400, 'Password akun pemilik tidak cocok');
	}

	const settings = (await rawDb
		.prepare('SELECT id FROM pengaturan WHERE cabang_id = ? AND kunci IS NULL LIMIT 1')
		.bind(branch)
		.first()) as { id: string } | null;
	if (!settings) throw new DomainError(409, 'Pengaturan cabang belum tersedia');

	return persistBranchPin(
		platform,
		rawDb,
		branch,
		session,
		String(settings.id),
		newPin,
		'pin.reset'
	);
}
