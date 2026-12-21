import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import type { BranchId } from '$lib/server/branchResolver';

declare global {
	// Diisi vite.config.ts (define) dari version di package.json.
	const __APP_VERSION__: string;

	namespace App {
		interface Error {
			message: string;
			code?: string;
			retryAfterSeconds?: number;
			details?: Record<string, unknown>;
		}

		interface Locals {
			cashierQuotaFallback?: boolean;
			authSession: {
				id: string;
				userId: string;
				username: string;
				role: string;
				branch?: string;
				createdAt: number;
				expiresAt: number;
				unlockedPages: string[];
				unlockExpiresAt: number;
			} | null;
		}

		interface Platform {
			env: {
				DB?: D1Database;
				DB_SAMARINDA_GROUP?: D1Database;
				DB_BALIKPAPAN_GROUP?: D1Database;
				DB_BERAU_GROUP?: D1Database;
				STORAGE?: R2Bucket;
				BRANCH_ACCOUNT_MODE?: 'gateway' | 'backend';
				BRANCH_CUTOVER_STATE?: 'open' | 'paused';
				BRANCH_OPERATIONAL_READY?: string;
				LEGACY_CUTOVER_STATE?: 'open' | 'paused';
				BRANCH_ACCOUNT_IDENTITY?: BranchId;
				// DurableObjectNamespace dibiarkan longgar: tipe Cloudflare-nya menyeret
				// signature fetch/Request CF yang bentrok dengan DOM Request di publisher.
				REALTIME_HUB?: {
					idFromName(nama: string): unknown;
					get(id: unknown): { fetch(request: Request): Promise<Response> };
				};
				R2_PUBLIC_URL?: string;
				KIOSK_PROJECTION_BRANCHES?: string;
				ANDROID_OFFLINE_CASH_SHIFT_HOURS?: string;
				POS_PRICE_SIGNING_KEY?: string;
				POS_PRICE_SIGNING_KEY_ID?: string;
				POS_PRICE_SIGNING_KEY_PREVIOUS?: string;
				POS_PRICE_SIGNING_KEY_PREVIOUS_ID?: string;
				POS_PRICE_SIGNING_KEYS_JSON?: string;
				VAPID_PUBLIC_KEY?: string;
				VAPID_PRIVATE_KEY?: string;
				VAPID_SUBJECT?: string;
				/** Situs pesan (zatiarasjuice) tempat pesanan web menunggu cek QRIS. HTTPS wajib. */
				WEB_ORDERS_URL?: string;
				/** Rahasia bersama dengan POS_API_TOKEN di situs pesan. */
				WEB_ORDERS_TOKEN?: string;
				/** Kunci HMAC-SHA256 opsional untuk bukti intake notifikasi Android staging. */
				POS_ANDROID_WEB_INTAKE_KEY?: string;
				NATIVE_ANDROID_PUSH_MODE?: string;
				NATIVE_ANDROID_PUSH_HOST?: string;
				NATIVE_ANDROID_FCM_PROJECT_ID?: string;
				NATIVE_ANDROID_FCM_CREDENTIALS?: string;
				NATIVE_ANDROID_PUSH?: {
					idFromName(nama: string): unknown;
					get(id: unknown): { fetch(request: Request): Promise<Response> };
				};
			};
			context?: { waitUntil(promise: Promise<unknown>): void };
		}
	}

	// Declare pwa-install web component
	namespace JSX {
		interface IntrinsicElements {
			'pwa-install': unknown;
		}
	}
}

export {};
