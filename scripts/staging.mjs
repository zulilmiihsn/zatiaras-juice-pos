#!/usr/bin/env node
// Offline inspection helpers for archived single-account staging configs.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const STAGING_CONFIGS = ['staging/wrangler.jsonc', 'staging/wrangler.realtime.jsonc'];
export const STAGING_DATABASES = {
	DB_SAMARINDA_GROUP: 'zatiaras-samarinda-group-staging',
	DB_BALIKPAPAN_GROUP: 'zatiaras-balikpapan-group-staging',
	DB_BERAU_GROUP: 'zatiaras-berau-group-staging'
};
const PLACEHOLDER = /STAGING_ID_[A-Z_]+/;

export function missingStagingIds(read = (file) => readFileSync(resolve(ROOT, file), 'utf8')) {
	return STAGING_CONFIGS.filter((file) => PLACEHOLDER.test(read(file)));
}

/** Ganti ID database per binding di config staging (placeholder atau ID lama). */
export function applyDatabaseIds(text, ids) {
	let next = text;
	for (const [binding, id] of Object.entries(ids)) {
		const pattern = new RegExp(
			`("binding": "${binding}",\\s*"database_name": "[^"]+",\\s*"database_id": ")[^"]+(")`
		);
		if (!pattern.test(next))
			throw new Error(`Binding ${binding} tidak ditemukan di config staging`);
		next = next.replace(pattern, `$1${id}$2`);
	}
	return next;
}

function check() {
	const missing = missingStagingIds();
	if (missing.length) {
		console.error(
			`Config staging legacy berisi placeholder di: ${missing.join(', ')}. Gunakan staging tiga akun.`
		);
		process.exit(1);
	}
	console.log('Config staging lengkap.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const command = process.argv[2];
	if (command === 'setup') await import('./retired-legacy-target.mjs');
	else if (command === 'check') check();
	else {
		console.error('Pakai: node scripts/staging.mjs <check>');
		process.exit(2);
	}
}
