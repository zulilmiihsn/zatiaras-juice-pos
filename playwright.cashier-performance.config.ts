import { defineConfig } from '@playwright/test';
import baseConfig from './playwright.config';

const {
	E2E_BASE_URL,
	E2E_EXTERNAL_SERVER,
	E2E_PORT,
	UAT_PASSWORD,
	ZATIARAS_E2E_CONFIG,
	ZATIARAS_E2E_STATE
} = process.env;

if (
	E2E_EXTERNAL_SERVER !== '1' ||
	!E2E_PORT ||
	E2E_BASE_URL !== `http://127.0.0.1:${E2E_PORT}` ||
	!UAT_PASSWORD ||
	!ZATIARAS_E2E_CONFIG ||
	!ZATIARAS_E2E_STATE
) {
	throw new Error('Jalankan QA performa kasir melalui scripts/run-playwright-local.mjs.');
}

export default defineConfig(baseConfig, {
	testMatch: '**/cashier-performance.qa.ts',
	timeout: 180_000,
	// Recording adds work to the same renderer whose frame timing is under test.
	use: { viewport: { width: 1280, height: 800 }, video: 'off' }
});
