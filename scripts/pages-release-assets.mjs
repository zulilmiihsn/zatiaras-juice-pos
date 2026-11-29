import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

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
