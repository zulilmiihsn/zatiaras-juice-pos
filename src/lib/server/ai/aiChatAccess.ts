import { type BranchContext, getD1Database } from '../branchResolver';
import { consumeRateLimit } from '../rateLimit';
import { requirePageAccess } from '../pageAccess';

const AI_WINDOW_MS = 15 * 60 * 1000;
const AI_MAX_REQUESTS = 40;

export interface AiRouteResult {
	status: number;
	body: Record<string, unknown>;
	headers?: Record<string, string>;
}

export type AiSession = NonNullable<App.Locals['authSession']>;

export async function checkAiChatRateLimit(
	platform: App.Platform | undefined,
	branch: BranchContext,
	userId: string
): Promise<AiRouteResult | null> {
	const db = getD1Database(platform?.env, branch);
	const rateLimit = await consumeRateLimit(
		db,
		branch,
		`aichat:user:${userId}`,
		AI_MAX_REQUESTS,
		AI_WINDOW_MS,
		platform
	);

	if (!rateLimit.available) {
		const message = 'AI chat sementara tidak tersedia. Coba lagi beberapa saat.';
		return {
			status: 503,
			body: {
				success: false,
				code: 'RATE_LIMITER_UNAVAILABLE',
				message,
				error: message
			},
			headers: { 'Retry-After': '5' }
		};
	}
	if (!rateLimit.allowed) {
		const message = 'Terlalu banyak request. Coba lagi beberapa menit lagi.';
		return {
			status: 429,
			body: {
				success: false,
				code: 'RATE_LIMITED',
				message,
				error: message,
				retryAfterSeconds: rateLimit.retryAfterSeconds
			},
			headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) }
		};
	}
	return null;
}

export async function checkAiChatPageAccess(
	platform: App.Platform | undefined,
	branch: BranchContext,
	session: AiSession
): Promise<void> {
	const db = getD1Database(platform?.env, branch);
	await requirePageAccess(db, session, 'laporan');
}
