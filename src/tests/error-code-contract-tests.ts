import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { registerHooks } from 'node:module';
import { isHttpError } from '@sveltejs/kit';
import { computeMetrics } from '../../scripts/quality-baseline.mjs';
import {
	requireAnyRole,
	requireAuthSession,
	requireExactRole,
	requireSessionBranch
} from '../lib/server/apiAuth';
import { DomainError, domainErrorResponse } from '../lib/server/domainError';
import { CheckoutDomainError, CheckoutUseCaseError } from '../lib/server/checkout/utils';
import { PRODUCT_IMAGE_MAX_BYTES } from '../lib/server/r2ObjectPolicy';
import { apiKitError, httpErrorFromDomain, parseBody } from '../lib/server/resourceRouteHelpers';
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
 * Kontrak kode error API.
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
		(thrown: unknown) => {
			if (!isHttpError(thrown, 409)) return false;
			const body = (thrown as { body?: App.Error }).body;
			return (
				body?.message === 'Konflik data' &&
				body?.code === 'VALIDATION_ERROR' &&
				!('retryAfterSeconds' in body) &&
				!('details' in body)
			);
		}
	);

	assert.throws(
		() => httpErrorFromDomain(err),
		(thrown: unknown) => {
			if (!isHttpError(thrown, 429)) return false;
			const body = (thrown as { body?: App.Error }).body;
			assert.deepEqual(body, {
				message: 'Terlalu banyak percobaan',
				code: 'RATE_LIMITED',
				retryAfterSeconds: 30,
				details: { scope: 'pin' }
			});
			return true;
		}
	);

	const checkoutErr = new CheckoutUseCaseError(
		429,
		'Terlalu banyak transaksi. Coba lagi 15 detik lagi',
		{
			code: 'RATE_LIMITED',
			retryAfterSeconds: 15
		}
	);
	assert.ok(checkoutErr instanceof DomainError);
	assert.ok(checkoutErr instanceof CheckoutDomainError);
	assert.ok(checkoutErr instanceof CheckoutUseCaseError);
	assert.equal(checkoutErr.status, 429);
	assert.equal(checkoutErr.code, 'RATE_LIMITED');
	assert.equal(checkoutErr.retryAfterSeconds, 15);
	const checkoutRes = domainErrorResponse(checkoutErr);
	assert.equal(checkoutRes.status, 429);
	assert.equal(checkoutRes.headers.get('Retry-After'), '15');
	assert.deepEqual(await checkoutRes.json(), {
		success: false,
		code: 'RATE_LIMITED',
		message: 'Terlalu banyak transaksi. Coba lagi 15 detik lagi',
		retryAfterSeconds: 15
	});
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
	{
		const oversizeForm = new FormData();
		oversizeForm.set(
			'file',
			new File([new Uint8Array(PRODUCT_IMAGE_MAX_BYTES + 1)], 'terlalu-besar.png', {
				type: 'image/png'
			})
		);
		await assertIndonesianEnvelope(
			await UPLOAD_POST({
				request: new Request('http://localhost/api/upload', {
					method: 'POST',
					body: oversizeForm
				}),
				locals: { authSession: owner },
				platform: { env: {} }
			} as never),
			413,
			'PAYLOAD_TOO_LARGE'
		);
	}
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

// Guard statis: tidak boleh ada bare kitError(status, 'pesan') tanpa objek ber-code di API/auth/helpers.
{
	const root = process.cwd();
	const collectServerRoutes = (dir: string, out: string[] = []): string[] => {
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name)
		)) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) collectServerRoutes(full, out);
			else if (entry.name === '+server.ts') out.push(full);
		}
		return out;
	};

	const targets = [
		...collectServerRoutes(join(root, 'src', 'routes', 'api')),
		join(root, 'src', 'lib', 'server', 'apiAuth.ts'),
		join(root, 'src', 'lib', 'server', 'resourceRouteHelpers.ts')
	];

	const violations: string[] = [];
	for (const file of targets) {
		const source = readFileSync(file, 'utf8');
		const rel = relative(root, file).replace(/\\/g, '/');

		const aliases = new Set<string>(['kitError']);
		for (const imp of source.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]@sveltejs\/kit['"]/g)) {
			for (const spec of imp[1].split(',')) {
				const m = /^\s*error(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(spec);
				if (m) aliases.add(m[1] ?? 'error');
			}
		}

		for (const alias of aliases) {
			const callRe = new RegExp(`(?<!\\.)\\b${alias}\\s*\\(`, 'g');
			for (const match of source.matchAll(callRe)) {
				const startIdx = match.index ?? 0;
				const lineStart = source.lastIndexOf('\n', startIdx) + 1;
				const prefix = source.slice(lineStart, startIdx);
				if (/^\s*(\/\/|\*)/.test(prefix)) continue;

				const openParenIdx = startIdx + match[0].length - 1;
				let depth = 0;
				let inQuote: string | null = null;
				let commaIdx = -1;
				let closeIdx = -1;
				for (let i = openParenIdx; i < source.length; i++) {
					const ch = source[i];
					if (inQuote) {
						if (ch === '\\') {
							i++;
							continue;
						}
						if (ch === inQuote) inQuote = null;
						continue;
					}
					if (ch === "'" || ch === '"' || ch === '`') {
						inQuote = ch;
						continue;
					}
					if (ch === '(' || ch === '{' || ch === '[') {
						depth++;
					} else if (ch === ')' || ch === '}' || ch === ']') {
						depth--;
						if (depth === 0) {
							closeIdx = i;
							break;
						}
					} else if (ch === ',' && depth === 1 && commaIdx === -1) {
						commaIdx = i;
					}
				}
				const lineNo = source.slice(0, startIdx).split('\n').length;
				if (commaIdx === -1 || closeIdx === -1) {
					violations.push(`${rel}:${lineNo} (${alias} tanpa argumen body terstruktur)`);
					continue;
				}
				const secondArg = source.slice(commaIdx + 1, closeIdx).trim();
				if (!secondArg.startsWith('{') || !/\bcode\s*:/.test(secondArg)) {
					violations.push(`${rel}:${lineNo} (${alias} tanpa { message, code })`);
				}
			}
		}
	}

	assert.deepEqual(
		violations,
		[],
		`Ditemukan pemanggilan bare kitError tanpa structured code:\n${violations.join('\n')}`
	);
}

// Kontrak HttpError terstruktur untuk apiKitError, parseBody, dan guard apiAuth.
{
	const assertKitHttpError = (
		fn: () => unknown,
		expectedStatus: number,
		expectedCode: string,
		expectedMessage: string
	) => {
		assert.throws(fn, (thrown: unknown) => {
			if (!isHttpError(thrown, expectedStatus)) return false;
			const body = (thrown as { body?: App.Error }).body;
			assert.equal(body?.code, expectedCode);
			assert.equal(body?.message, expectedMessage);
			return true;
		});
	};

	const assertAsyncKitHttpError = async (
		fn: () => Promise<unknown>,
		expectedStatus: number,
		expectedCode: string,
		expectedMessage: string
	) => {
		await assert.rejects(fn, (thrown: unknown) => {
			if (!isHttpError(thrown, expectedStatus)) return false;
			const body = (thrown as { body?: App.Error }).body;
			assert.equal(body?.code, expectedCode);
			assert.equal(body?.message, expectedMessage);
			return true;
		});
	};

	assertKitHttpError(
		() => apiKitError(400, 'Payload tidak valid'),
		400,
		'VALIDATION_ERROR',
		'Payload tidak valid'
	);
	assertKitHttpError(
		() => apiKitError(404, 'Sesi tidak ditemukan'),
		404,
		'NOT_FOUND',
		'Sesi tidak ditemukan'
	);
	assertKitHttpError(
		() => apiKitError(503, 'Layanan tidak siap'),
		503,
		'SERVICE_UNAVAILABLE',
		'Layanan tidak siap'
	);
	assertKitHttpError(
		() => apiKitError(403, 'Branch tidak sesuai session', 'BRANCH_FORBIDDEN'),
		403,
		'BRANCH_FORBIDDEN',
		'Branch tidak sesuai session'
	);

	await assertAsyncKitHttpError(
		() =>
			parseBody(
				new Request('http://localhost/api/bahan', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: '{json-rusak'
				})
			),
		400,
		'INVALID_JSON',
		'Format data tidak valid'
	);
	await assertAsyncKitHttpError(
		() =>
			parseBody(
				new Request('http://localhost/api/bahan', {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'Content-Length': String(2 * 1024 * 1024)
					},
					body: '{}'
				})
			),
		413,
		'PAYLOAD_TOO_LARGE',
		'Data yang dikirim terlalu besar'
	);

	assertKitHttpError(
		() => requireAuthSession({ authSession: null }),
		401,
		'UNAUTHORIZED',
		'Login diperlukan'
	);

	const kasirLocals: App.Locals = {
		authSession: {
			id: 's-kasir',
			userId: 'u-kasir',
			username: 'kasir',
			role: 'kasir',
			branch: 'samarinda',
			createdAt: 0,
			expiresAt: Date.now() + 60_000,
			unlockedPages: [],
			unlockExpiresAt: 0
		}
	};

	assertKitHttpError(
		() => requireSessionBranch(kasirLocals, 'cabang-tak-dikenal'),
		400,
		'INVALID_BRANCH',
		'Branch tidak valid'
	);
	assertKitHttpError(
		() => requireSessionBranch(kasirLocals, 'berau'),
		403,
		'BRANCH_FORBIDDEN',
		'Branch tidak sesuai session'
	);
	assertKitHttpError(
		() => requireAnyRole('kasir', ['pemilik']),
		403,
		'FORBIDDEN',
		'Role tidak memiliki akses'
	);
	assertKitHttpError(
		() => requireExactRole('admin', ['pemilik']),
		403,
		'FORBIDDEN',
		'Role tidak memiliki akses'
	);
}

console.log(`error-code-contract-tests: ${errorCodes.length} code terdaftar, kontrak stabil`);
process.exit(0);
