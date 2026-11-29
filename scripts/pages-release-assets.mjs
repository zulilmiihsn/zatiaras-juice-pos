import assert from 'node:assert/strict';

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
