import assert from 'node:assert/strict';
import type { BranchId } from '../../lib/server/branchResolver';
import { createBranchStorageGateway } from '../../lib/server/branchStorageGateway';
import {
	checkLiveBranchConnection,
	checkPausedBranchConnection
} from '../../lib/server/pausedBranchConnection';
import { createBranchStorageClient } from '../../lib/server/branchStorageClient';
import storageWorker from '../../../staging/branch-storage-worker';

export async function verifyBranchStorageGateway(): Promise<void> {
	const secrets = new Map<BranchId, string>([
		['samarinda', 's'.repeat(32)],
		['balikpapan', 'b'.repeat(32)],
		['berau', 'r'.repeat(32)]
	]);
	let value: Uint8Array | undefined;
	let fail = false;
	const bucket: Parameters<typeof createBranchStorageGateway>[0] = {
		async put(_key, bytes) {
			if (fail) throw new Error('secret');
			value = bytes;
		},
		async get() {
			if (fail) throw new Error('secret');
			return value
				? {
						body: new ReadableStream({
							start(c) {
								c.enqueue(value!);
								c.close();
							}
						}),
						httpMetadata: { contentType: 'image/png' }
					}
				: null;
		},
		async delete() {
			value = undefined;
		}
	};
	const handle = createBranchStorageGateway(bucket, secrets);
	const readOnly = createBranchStorageGateway(bucket, secrets, { readOnly: true });
	const request = (
		secret: string,
		key: string,
		method = 'GET',
		body?: Uint8Array,
		contentType = 'image/png'
	) =>
		handle(
			new Request(`https://storage.test/object?${new URLSearchParams({ key })}`, {
				method,
				headers: { 'x-storage-secret': secret, 'content-type': contentType },
				body: body ? new Uint8Array(body).buffer : undefined
			})
		);
	const own = 'produk/berau/1234.png';
	const probe = (method: string, secret: string) =>
		readOnly(
			new Request(`https://storage.test/object?key=${own}`, {
				method,
				headers: { 'x-storage-secret': secret, 'content-type': 'image/png' },
				body: method === 'PUT' ? new Uint8Array([9]) : undefined
			})
		);
	assert.equal((await probe('PUT', secrets.get('berau')!)).status, 405);
	assert.equal(value, undefined, 'Read-only PUT cannot touch the bucket');
	assert.equal((await request('invalid', own)).status, 401);
	assert.equal((await request(secrets.get('samarinda')!, own)).status, 404);
	assert.equal((await request(secrets.get('berau')!, own, 'PUT', new Uint8Array([1]))).status, 204);
	assert.equal((await probe('DELETE', secrets.get('berau')!)).status, 405);
	assert.equal((await probe('GET', secrets.get('samarinda')!)).status, 404);
	assert.deepEqual(
		[...new Uint8Array(await (await probe('GET', secrets.get('berau')!)).arrayBuffer())],
		[1]
	);
	assert.deepEqual(
		[...new Uint8Array(await (await request(secrets.get('berau')!, own)).arrayBuffer())],
		[1]
	);
	assert.equal(
		(await request(secrets.get('berau')!, own, 'PUT', new Uint8Array(5 * 1024 * 1024 + 1))).status,
		413
	);
	assert.equal(
		(
			await request(
				secrets.get('berau')!,
				'arsip/berau/2025/arsip-berau-sebelum-2025-1234abcd.json',
				'DELETE'
			)
		).status,
		403
	);
	fail = true;
	const failed = await request(secrets.get('berau')!, own);
	assert.equal(failed.status, 503);
	assert.equal(await failed.text(), '');
}

export async function verifyBranchStorageClientAdapter(): Promise<void> {
	const secrets = new Map<BranchId, string>([
		['samarinda', 's'.repeat(32)],
		['balikpapan', 'b'.repeat(32)],
		['berau', 'r'.repeat(32)]
	]);
	let stored: Uint8Array | undefined;
	let metadata: Record<string, string> | undefined;
	let fail = false;
	const gateway = createBranchStorageGateway(
		{
			async put(
				_key,
				value,
				options: { customMetadata?: Record<string, string>; onlyIf?: { etagDoesNotMatch: string } }
			) {
				if (fail) throw new Error('storage down');
				if (stored && options.onlyIf?.etagDoesNotMatch === '*') return null;
				stored = value;
				metadata = options.customMetadata;
			},
			async get() {
				if (fail) throw new Error('storage down');
				const bytes = stored;
				return bytes
					? {
							body: new ReadableStream({
								start(c) {
									c.enqueue(bytes);
									c.close();
								}
							}),
							httpMetadata: { contentType: 'application/json' }
						}
					: null;
			},
			async delete() {
				stored = undefined;
			}
		},
		secrets
	);
	const client = createBranchStorageClient(
		'berau',
		'https://storage.test',
		secrets.get('berau')!,
		gateway
	);
	const key = 'arsip/berau/2025/arsip-berau-sebelum-2025-1234abcd.json';
	assert.equal(await client.get(key), null);
	await client.put(key, '{"test":true}', {
		httpMetadata: { contentType: 'application/json' },
		customMetadata: { branch: 'berau', sha256: '1234', uploaded_by: 'Kasir É' }
	});
	assert.deepEqual(metadata, { branch: 'berau', sha256: '1234', uploaded_by: 'Kasir É' });
	assert.equal(await (await client.get(key))!.text(), '{"test":true}');
	const replacements = await Promise.all([
		client.put(key, '{"test":null}', { httpMetadata: { contentType: 'application/json' } }),
		client.put(key, '{"test":true}', { httpMetadata: { contentType: 'application/json' } })
	]);
	assert.deepEqual(replacements, [null, null]);
	assert.equal(await (await client.get(key))!.text(), '{"test":true}');
	assert.deepEqual(metadata, { branch: 'berau', sha256: '1234', uploaded_by: 'Kasir É' });
	await assert.rejects(() =>
		client.put(key, '{}', {
			httpMetadata: { contentType: 'application/json' },
			customMetadata: { branch: 'samarinda' }
		})
	);
	await assert.rejects(() => client.get('produk/samarinda/1234.png'));
	fail = true;
	await assert.rejects(() => client.get(key), /sementara tidak tersedia/);
	await assert.rejects(
		() => client.put(key, '{}', { httpMetadata: { contentType: 'application/json' } }),
		/sementara tidak tersedia/
	);
	assert.throws(() =>
		createBranchStorageClient('berau', 'http://storage.test', secrets.get('berau')!, gateway)
	);
}

export async function verifyBranchStorageWorkerSecurity(): Promise<void> {
	const request = new Request('https://storage.test/object?key=produk%2Fberau%2F1234.png');
	assert.equal((await storageWorker.fetch(request, {})).status, 503);
	const env = {
		STORAGE: { get: async () => null },
		STORAGE_SECRET_SAMARINDA: 's'.repeat(32),
		STORAGE_SECRET_BALIKPAPAN: 'b'.repeat(32),
		STORAGE_SECRET_BERAU: 'r'.repeat(32)
	};
	assert.equal((await storageWorker.fetch(request, env)).status, 401);
	assert.equal(
		(
			await storageWorker.fetch(
				new Request(request, { headers: { 'x-storage-secret': env.STORAGE_SECRET_BERAU } }),
				env
			)
		).status,
		404
	);
	assert.equal(
		(
			await storageWorker.fetch(request, {
				...env,
				STORAGE_SECRET_BERAU: env.STORAGE_SECRET_SAMARINDA
			})
		).status,
		503
	);
}

export async function verifyBranchStorageWorkerReadOnlyExit(): Promise<void> {
	let puts = 0;
	const env = {
		STORAGE: {
			put: async () => {
				puts++;
			}
		},
		STORAGE_SECRET_SAMARINDA: 's'.repeat(32),
		STORAGE_SECRET_BALIKPAPAN: 'b'.repeat(32),
		STORAGE_SECRET_BERAU: 'r'.repeat(32)
	};
	const put = (readOnly: string, secret = env.STORAGE_SECRET_BERAU) =>
		storageWorker.fetch(
			new Request('https://storage.test/object?key=produk%2Fberau%2F1234.png', {
				method: 'PUT',
				headers: { 'x-storage-secret': secret, 'content-type': 'image/png' },
				body: new Uint8Array([1])
			}),
			{ ...env, STORAGE_PRODUCTION_READ_ONLY: readOnly }
		);
	assert.equal((await put('yes')).status, 405);
	assert.equal((await put('invalid')).status, 405);
	assert.equal((await put('no', env.STORAGE_SECRET_SAMARINDA)).status, 404);
	assert.equal(puts, 0);
	assert.equal((await put('no')).status, 204);
	assert.equal(puts, 1);
}

export async function verifyPausedBranchProbe(): Promise<void> {
	let shifts = 0;
	let relayStatus = 404;
	let reads = 0;
	const env = {
		DB_SAMARINDA_GROUP: {
			prepare(sql: string) {
				assert.match(sql, /^SELECT\s+\(SELECT COUNT\(\*\) FROM sesi_toko WHERE cabang_id = \?/);
				assert.match(sql, /FROM kiosk_shift_cutover WHERE cabang_id = \?/);
				return {
					bind(branch: string, fenceBranch: string) {
						assert.equal(branch, 'samarinda');
						assert.equal(fenceBranch, branch);
						return { first: async () => ({ shifts, managed: 0 }) };
					}
				};
			}
		},
		BRANCH_STORAGE_ORIGIN: 'https://storage.test',
		BRANCH_STORAGE_SECRET: 'storage'.repeat(6),
		BRANCH_STORAGE_LOCAL: {
			async fetch(request: Request) {
				reads++;
				assert.equal(request.method, 'GET');
				assert.match(new URL(request.url).searchParams.get('key') ?? '', /^produk\/samarinda\//);
				return new Response(null, { status: relayStatus });
			}
		}
	};
	assert.equal((await checkPausedBranchConnection(env, 'samarinda')).status, 204);
	assert.equal(reads, 1);
	assert.equal((await checkPausedBranchConnection(env, 'berau')).status, 503);
	shifts = 1;
	assert.equal((await checkPausedBranchConnection(env, 'samarinda')).status, 503);
	assert.equal(reads, 1);
	shifts = 0;
	relayStatus = 401;
	assert.equal((await checkPausedBranchConnection(env, 'samarinda')).status, 503);
	assert.equal(reads, 2);
}

export async function verifyLiveBranchProbe(): Promise<void> {
	let managed = 1;
	let status = { shift: 'open', paused: false, pending: 2 };
	const env = {
		KIOSK_PROJECTION_BRANCHES: 'samarinda',
		DB_SAMARINDA_GROUP: {
			prepare(sql: string) {
				assert.match(sql, /^SELECT .* FROM kiosk_shift_cutover WHERE cabang_id = \?/);
				return {
					bind(branch: string) {
						assert.equal(branch, 'samarinda');
						return { first: async () => (managed ? { cabang_id: branch } : null) };
					}
				};
			}
		},
		REALTIME_HUB: {
			idFromName: (name: string) => name,
			get(name: string) {
				assert.equal(name, 'cashier:samarinda');
				return { fetch: async () => Response.json(status) };
			}
		}
	};
	const check = () => checkLiveBranchConnection(env, 'samarinda');
	const active = await check();
	assert.equal(active.status, 204);
	assert.equal(active.headers.get('x-zpos-coordinator-shift'), 'open');
	assert.equal(active.headers.get('cache-control'), 'no-store');
	assert.equal(await active.text(), '');
	status = { shift: 'closed', paused: false, pending: 0 };
	assert.equal((await check()).status, 204);
	status = { ...status, paused: true };
	assert.equal((await check()).status, 503);
	status = { ...status, shift: 'uninitialized', paused: false };
	assert.equal((await check()).status, 503);
	status = { ...status, shift: 'open' };
	managed = 0;
	assert.equal((await check()).status, 503);
	assert.equal((await checkLiveBranchConnection(env, 'berau')).status, 503);
}
