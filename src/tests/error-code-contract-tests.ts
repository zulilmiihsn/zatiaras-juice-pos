import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { isHttpError } from '@sveltejs/kit';
import { computeMetrics } from '../../scripts/quality-baseline.mjs';
import { DomainError, domainErrorResponse } from '../lib/server/domainError';
import { httpErrorFromDomain } from '../lib/server/resourceRouteHelpers';
import { POST as CACHE_METRICS_POST } from '../routes/api/cache-metrics/+server';
import { POST as GANTIKEAMANAN_POST } from '../routes/api/gantikeamanan/+server';
import {
	GET as SECURITY_EVENTS_GET,
	POST as SECURITY_EVENTS_POST
} from '../routes/api/security-events/+server';
import { handleRealtimeRequest } from '../lib/server/realtimeRequestHandler';

const envHook = registerHooks({
	resolve(specifier, context, next) {
		if (specifier === '$env/dynamic/private') {
			return { url: 'data:text/javascript,export const env={};', shortCircuit: true };
		}
		return next(specifier, context);
	}
});
const {
	DELETE: UPLOAD_DELETE,
	GET: UPLOAD_GET,
	POST: UPLOAD_POST
} = await import('../routes/api/upload/+server');
envHook.deregister();

/**
 * Kontrak error code API (MNT-05).
 * UI dan operator boleh bergantung pada `code`, bukan teks pesan.
 * Menambah/menghapus code = review kompatibilitas + update registry ini.
 */
const APPROVED_ERROR_CODES = [
	'BRANCH_FORBIDDEN',
	'CSRF_INVALID',
	'FORBIDDEN',
	'INVALID_BRANCH',
	'INVALID_CREDENTIALS',
	'INVALID_JSON',
	'INVALID_ROLE',
	'NOT_FOUND',
	'NO_DATA',
	'PAYLOAD_TOO_LARGE',
	'RATE_LIMITED',
	'RATE_LIMITER_UNAVAILABLE',
	'SERVER_ERROR',
	'SERVICE_UNAVAILABLE',
	'UNAUTHORIZED',
	'UNSUPPORTED_EVENT_TYPE',
	'USERNAME_EXISTS',
	'VALIDATION_ERROR',
	'WEAK_PASSWORD'
];

const { errorCodes } = computeMetrics();
assert.deepEqual(
	errorCodes,
	APPROVED_ERROR_CODES,
	`error code berubah: tambah/hapus code hanya lewat review kompatibilitas. Aktual: ${errorCodes.join(', ')}`
);

// Code kritis yang dipakai UI/auth wajib tetap ada.
for (const required of [
	'VALIDATION_ERROR',
	'BRANCH_FORBIDDEN',
	'RATE_LIMITED',
	'NO_DATA',
	'SERVER_ERROR',
	'SERVICE_UNAVAILABLE',
	'UNAUTHORIZED'
]) {
	assert.ok(errorCodes.includes(required), `error code kritis hilang: ${required}`);
}

// DomainError + mapping HTTP boundary + envelope terstandar berbahasa Indonesia.
{
	const err = new DomainError(429, 'Terlalu banyak percobaan', {
		code: 'RATE_LIMITED',
		retryAfterSeconds: 30,
		details: { scope: 'pin' }
	});
	assert.ok(err instanceof DomainError);
	assert.equal(err.status, 429);
	assert.equal(err.code, 'RATE_LIMITED');
	assert.equal(err.retryAfterSeconds, 30);

	const res = domainErrorResponse(err);
	assert.equal(res.status, 429);
	assert.equal(res.headers.get('Retry-After'), '30');
	assert.deepEqual(await res.json(), {
		success: false,
		code: 'RATE_LIMITED',
		message: 'Terlalu banyak percobaan',
		retryAfterSeconds: 30,
		details: { scope: 'pin' }
	});

	assert.throws(
		() => httpErrorFromDomain(new DomainError(409, 'Konflik data')),
		(thrown: unknown) =>
			isHttpError(thrown, 409) &&
			(thrown as { body?: { message?: string } }).body?.message === 'Konflik data'
	);
}

{
	const owner = {
		id: 's-owner',
		userId: 'u-owner',
		username: 'pemilik',
		role: 'pemilik',
		branch: 'samarinda',
		createdAt: 0,
		expiresAt: Date.now() + 60_000,
		unlockedPages: [],
		unlockExpiresAt: 0
	};
	const kasir = { ...owner, role: 'kasir' };
	const assertIndonesianEnvelope = async (
		res: Response,
		expectedStatus: number,
		expectedCode: string
	) => {
		assert.equal(res.status, expectedStatus);
		const body = (await res.json()) as { success?: unknown; code?: unknown; message?: unknown };
		assert.equal(body.success, false);
		assert.equal(body.code, expectedCode);
		assert.equal(typeof body.message, 'string');
		assert.ok(String(body.message).length > 0);
		assert.doesNotMatch(
			String(body.message),
			/^(Not found|Forbidden|Method not allowed|No file provided|Storage unavailable|Upload failed|Delete failed|Invalid )/i
		);
	};

	await assertIndonesianEnvelope(
		await UPLOAD_GET({
			url: new URL('http://localhost/api/upload?key=bad'),
			platform: { env: {} }
		} as never),
		404,
		'NOT_FOUND'
	);
	await assertIndonesianEnvelope(
		await UPLOAD_POST({
			request: new Request('http://localhost/api/upload', { method: 'POST', body: new FormData() }),
			locals: { authSession: owner },
			platform: { env: {} }
		} as never),
		400,
		'VALIDATION_ERROR'
	);
	await assertIndonesianEnvelope(
		await UPLOAD_DELETE({
			request: new Request('http://localhost/api/upload', {
				method: 'DELETE',
				body: JSON.stringify({ key: 'produk/berau/123e4567-e89b-12d3-a456-426614174000.png' })
			}),
			locals: { authSession: owner },
			platform: { env: {} }
		} as never),
		403,
		'BRANCH_FORBIDDEN'
	);
	await assertIndonesianEnvelope(
		await CACHE_METRICS_POST({
			request: new Request('http://localhost/api/cache-metrics', {
				method: 'POST',
				body: JSON.stringify({ page: 'invalid', stats: {} })
			}),
			getClientAddress: () => '127.0.0.1',
			locals: { authSession: owner }
		} as never),
		400,
		'VALIDATION_ERROR'
	);
	await assertIndonesianEnvelope(
		await GANTIKEAMANAN_POST({
			request: new Request('http://localhost/api/gantikeamanan', { method: 'POST', body: '{}' }),
			getClientAddress: () => '127.0.0.1',
			locals: { authSession: kasir },
			platform: { env: {} }
		} as never),
		403,
		'FORBIDDEN'
	);
	await assertIndonesianEnvelope(
		await SECURITY_EVENTS_GET({
			url: new URL('http://localhost/api/security-events'),
			locals: { authSession: kasir }
		} as never),
		403,
		'FORBIDDEN'
	);
	await assertIndonesianEnvelope(
		await SECURITY_EVENTS_POST({
			request: new Request('http://localhost/api/security-events', {
				method: 'POST',
				body: JSON.stringify({ eventType: 'client_error', data: { detail: 'x'.repeat(5000) } })
			}),
			getClientAddress: () => '127.0.0.2',
			locals: { authSession: owner },
			platform: { env: {} }
		} as never),
		413,
		'PAYLOAD_TOO_LARGE'
	);
	const rtRes = await handleRealtimeRequest(
		new Request('http://localhost/api/realtime', { method: 'POST' }),
		undefined
	);
	assert.ok(rtRes);
	await assertIndonesianEnvelope(rtRes, 405, 'VALIDATION_ERROR');
}

console.log(`error-code-contract-tests: ${errorCodes.length} code terdaftar, kontrak stabil`);
process.exit(0);
