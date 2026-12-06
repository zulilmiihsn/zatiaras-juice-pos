// Read-only header audit; supply SUPABASE_ACCESS_TOKEN, CLOUDFLARE_API_TOKEN,
// CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_DATABASE_ID through the environment.
// The result is not a consistent cross-database snapshot or approval to import.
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
				{
					branch,
					targetAccount: process.env.CLOUDFLARE_ACCOUNT_ID,
					targetDatabase: process.env.CLOUDFLARE_DATABASE_ID,
					period: '2026-11-14..2026-12-05 WITA',
					headerOnly: true,
					...report
				},
				null,
				2
			)
		);
		console.log('Read-only; hasil ini bukan persetujuan impor atau bukti kesamaan seluruh field.');
	} catch {
		console.error(
			'Audit gagal. Periksa konfigurasi akses, data, dan koneksi; tidak ada perubahan yang dilakukan.'
		);
		process.exitCode = 1;
	}
}
