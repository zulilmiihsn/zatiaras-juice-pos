export const GROUPS = [
	{
		binding: 'DB_SAMARINDA_GROUP',
		branches: ['samarinda']
	},
	{
		binding: 'DB_BALIKPAPAN_GROUP',
		branches: ['balikpapan']
	},
	{
		binding: 'DB_BERAU_GROUP',
		branches: ['berau']
	}
];
export const ROLES = ['kasir', 'pemilik'];

export function parseArgs(argv) {
	const options = {
		live: false,
		envFile: null,
		outputDir: null,
		baseUrl: null,
		uatBranch: null,
		journalDir: null,
		verifyHandoff: null
	};
	const valued = new Set([
		'--env-file',
		'--output-dir',
		'--base-url',
		'--uat-branch',
		'--journal-dir',
		'--verify-handoff'
	]);
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === '--' && index === 0) continue;
		if (arg === '--live') options.live = true;
		else if (valued.has(arg)) {
			const value = argv[index + 1];
			if (!value || value.startsWith('--')) throw new Error(`Nilai ${arg} wajib diisi`);
			index += 1;
			if (arg === '--env-file') options.envFile = value;
			if (arg === '--output-dir') options.outputDir = value;
			if (arg === '--base-url') options.baseUrl = value;
			if (arg === '--uat-branch') options.uatBranch = value;
			if (arg === '--journal-dir') options.journalDir = value;
			if (arg === '--verify-handoff') options.verifyHandoff = value;
		} else throw new Error(`Argumen tidak diizinkan: ${arg}`);
	}
	if (!options.live) throw new Error('Rotasi production memerlukan --live');
	if (!options.verifyHandoff && !options.outputDir) {
		throw new Error('--output-dir absolut di luar workspace wajib diisi');
	}
	if (options.uatBranch && !GROUPS.some((group) => group.branches.includes(options.uatBranch))) {
		throw new Error('--uat-branch tidak termasuk allowlist');
	}
	if (options.uatBranch && (!options.baseUrl || !options.journalDir)) {
		throw new Error('--uat-branch memerlukan --base-url dan --journal-dir');
	}
	if (options.baseUrl && new URL(options.baseUrl).protocol !== 'https:') {
		throw new Error('--base-url production wajib HTTPS');
	}
	if (options.verifyHandoff && !options.baseUrl) {
		throw new Error('--verify-handoff memerlukan --base-url');
	}
	return options;
}
