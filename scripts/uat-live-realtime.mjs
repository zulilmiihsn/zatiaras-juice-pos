import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAllowlistedEnv, redactValues } from './d1-backup.mjs';
import { UAT_ENV_KEYS, normalizeForCompare, parseCliArgs } from './uat-live/config.mjs';
import { runUat } from './uat-live/run.mjs';
import { runSelfTest } from './uat-live/self-test.mjs';

export { parseCliArgs, buildMinimalChildEnv } from './uat-live/config.mjs';
export { openRawSocket, exactRealtimePredicate } from './uat-live/realtime.mjs';
export { atomicWriteJournal } from './uat-live/journal.mjs';
export { createUatRtkRunner, lookupByIdempotency } from './uat-live/d1-lookup.mjs';
export { runUat } from './uat-live/run.mjs';
export { runSelfTest } from './uat-live/self-test.mjs';

const MODULE_FILE = fileURLToPath(import.meta.url);

export async function main(argv = process.argv.slice(2)) {
	const options = parseCliArgs(argv);
	if (options.selfTest) {
		await runSelfTest();
		return;
	}
	const secrets = await loadAllowlistedEnv(options.envFile, UAT_ENV_KEYS);
	const safeSecrets = secrets;
	try {
		const result = await runUat(options);
		console.log(
			`PASS live UAT: branch=${result.branch ?? options.branch} realtime=2 cleanup=verified`
		);
	} catch (error) {
		const message = redactValues(
			error instanceof Error ? error.message : String(error),
			safeSecrets
		);
		if (error?.code === 'HUMAN_NEEDED') {
			console.error(message);
			console.error(
				`Resume setelah tepat satu sesi toko aktif: rtk node scripts/uat-live-realtime.mjs --live --base-url ${options.baseUrl} --branch ${options.branch} --env-file ${options.envFile} --journal-dir ${options.journalDir}`
			);
			process.exitCode = 2;
			return;
		}
		console.error(`FAILED: ${message}`);
		if (options.journalDir && options.branch) {
			console.error(
				`Cleanup aman: rtk node scripts/uat-live-realtime.mjs --live --cleanup-only --base-url ${options.baseUrl} --branch ${options.branch} --env-file ${options.envFile} --journal-dir ${options.journalDir}`
			);
		}
		process.exitCode = 1;
	}
}

const isCli =
	process.argv[1] &&
	normalizeForCompare(MODULE_FILE) === normalizeForCompare(resolve(process.argv[1]));
if (isCli) {
	main().catch((error) => {
		console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	});
}
