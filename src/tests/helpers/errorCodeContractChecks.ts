import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { isHttpError } from '@sveltejs/kit';
import {
	requireAnyRole,
	requireAuthSession,
	requireExactRole,
	requireSessionBranch
} from '../../lib/server/apiAuth';
import { apiKitError, parseBody } from '../../lib/server/resourceRouteHelpers';

// Guard statis: tidak boleh ada bare kitError(status, 'pesan') tanpa objek ber-code di API/auth/helpers.
export function assertNoBareKitErrorCalls(): void {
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
export async function assertStructuredHttpErrorContracts(): Promise<void> {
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
