import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** @param {Buffer | ArrayBuffer} bytes */
export function immutableAssetHash(bytes) {
	return createHash('sha256')
		.update(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes))
		.digest('hex');
}

/** Read immutable JS/CSS entrypoints from SvelteKit's SSR response. */
export function immutablePageAssets(html) {
	const paths = [
		...new Set(
			html.match(/\/_app\/immutable\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.(?:js|css)(?![\w.-])/g) ?? []
		)
	];
	assert.ok(
		paths.some((path) => path.startsWith('/_app/immutable/entry/app.')),
		'Entry aplikasi tidak ditemukan pada HTML'
	);
	return paths.sort();
}

/** Merge only previous immutable assets into a fresh, owned Pages staging directory. */
export async function retainPreviousImmutableAssets(previousRoot, stagingRoot, previousHashes) {
	const prefix = '_app/immutable/';
	const entries = Object.entries(previousHashes).filter(([file]) => file.startsWith(prefix));
	assert.ok(
		entries.some(([file]) => file.startsWith(`${prefix}entry/app.`)),
		'Entry rilis sebelumnya hilang'
	);
	const source = await realpath(previousRoot);
	const target = await realpath(stagingRoot);
	assert.notEqual(source, target, 'Aset lama dan direktori staging harus terpisah');
	for (const [file, sha256] of entries) {
		assert.match(
			file,
			/^_app\/immutable\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.(?:js|css)$/,
			'Path aset immutable tidak valid'
		);
		assert.match(sha256, /^[a-f0-9]{64}$/, 'Manifest aset immutable tidak valid');
		const from = join(source, file);
		assert.ok(
			(await lstat(from)).isFile() && (await realpath(from)) === from,
			'Aset sebelumnya bukan file biasa'
		);
		const bytes = await readFile(from);
		assert.equal(immutableAssetHash(bytes), sha256, `Hash aset sebelumnya tidak cocok: ${file}`);

		const to = join(target, file);
		const parent = dirname(to);
		await mkdir(parent, { recursive: true });
		assert.equal(await realpath(parent), parent, 'Direktori aset staging bukan direktori biasa');
		try {
			await writeFile(to, bytes, { flag: 'wx', mode: 0o600 });
		} catch (cause) {
			if (cause.code !== 'EEXIST') throw cause;
			assert.ok((await lstat(to)).isFile(), 'Aset staging bukan file biasa');
			assert.equal(
				immutableAssetHash(await readFile(to)),
				sha256,
				`Kedua rilis memakai path immutable yang sama dengan isi berbeda: ${file}`
			);
		}
	}
	return new Map(entries.map(([file, hash]) => [`/${file}`, hash]));
}

/** The canonical Pages ID can be visible before the public hostname serves its assets. */
export async function waitForPublicPagesAssets(
	fetchPublic,
	assetHashes,
	isExpectedDeployment,
	delays = [0, 2000, 4000, 8000, 16_000, 20_000, 20_000]
) {
	assert.ok(delays.length, 'Verifikasi aset memerlukan minimal satu percobaan');
	let lastFailure;
	for (const delay of delays) {
		if (delay) await sleep(delay);
		assert.ok(await isExpectedDeployment(), 'Deployment Pages berubah selama verifikasi aset');
		try {
			const login = await fetchPublic('/login');
			if (login.status !== 200 || login.headers.get('x-zpos-gateway') !== 'branch-open') {
				await login.body?.cancel();
				throw Error('Login publik Pages belum siap');
			}
			assert.ok(
				immutablePageAssets(await login.text()).every((path) => assetHashes.has(path)),
				'Login publik belum merujuk aset rilis'
			);
			for (const [asset, sha256] of assetHashes) {
				const response = await fetchPublic(asset);
				if (response.status !== 200) {
					await response.body?.cancel();
					throw Error(`Aset publik tidak tersedia: ${asset} (HTTP ${response.status})`);
				}
				assert.equal(
					immutableAssetHash(await response.arrayBuffer()),
					sha256,
					`Hash aset publik berbeda: ${asset}`
				);
			}
		} catch (cause) {
			lastFailure = cause;
			continue;
		}
		assert.ok(await isExpectedDeployment(), 'Deployment Pages berubah selama verifikasi aset');
		return;
	}
	throw lastFailure;
}
