import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
