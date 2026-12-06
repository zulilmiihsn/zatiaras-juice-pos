import { auditLegacyHeaders } from '../src/lib/server/legacyMigrationAudit.ts';

const branch = process.argv[2];
if (branch !== 'samarinda' && branch !== 'berau') {
	console.error('Gunakan: pnpm audit:legacy-headers samarinda|berau');
	process.exitCode = 1;
} else {
	try {
		const report = await auditLegacyHeaders({
			branch,
			project: branch === 'samarinda' ? 'qmlzwklzahcfigjpoavz' : 'ljwgusovgbjgksywiisf',
			account: process.env.CLOUDFLARE_ACCOUNT_ID ?? '',
			database: process.env.CLOUDFLARE_DATABASE_ID ?? '',
			supabaseToken: process.env.SUPABASE_ACCESS_TOKEN ?? '',
			cloudflareToken: process.env.CLOUDFLARE_API_TOKEN ?? ''
		});
		console.log(
			JSON.stringify(
				{ branch, period: '2026-11-14..2026-12-05 WITA', headerOnly: true, ...report },
				null,
				2
			)
		);
		console.log('Read-only; hasil ini bukan persetujuan impor atau bukti kesamaan seluruh field.');
	} catch (error) {
		console.error(
			'Audit gagal:',
			error instanceof Error ? error.message : 'kesalahan tidak diketahui'
		);
		process.exitCode = 1;
	}
}
