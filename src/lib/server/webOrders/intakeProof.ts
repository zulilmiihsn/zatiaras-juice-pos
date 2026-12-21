import { outletForBranch, type BranchId } from '../branchResolver';
import { NATIVE_PUSH_HOST } from '../nativeAndroidPush';
import { constantTimeEqual } from '../secureCompare';
import { WEB_ORDER_ID } from './client';

export const WEB_INTAKE_PROOF_HEADER = 'x-zpos-web-intake-proof';

const STAGING_ORIGIN = `https://${NATIVE_PUSH_HOST}`;
const NOTIFY_PATH = '/api/public/web-orders/notify';
const PILOT_BRANCH: BranchId = 'samarinda';
const KEY_PATTERN = /^[a-f0-9]{64}$/;
const PROOF_PATTERN = /^v1\.(ZT-[A-Z2-9]{6})\.(\d{1,16})\.([a-f0-9]{64})$/;
const TTL_MS = 120_000;
const encoder = new TextEncoder();

/**
 * Verifies the optional HMAC-SHA256 intake proof sent by zatiarasjuice staging on
 * POST /api/public/web-orders/notify. Matches native-intake-proof.ts byte-for-byte.
 * Returns the verified web order ID, or null when unconfigured/absent/invalid.
 */
export async function verifyStageWebIntake(
	url: URL,
	proof: string | null | undefined,
	env: Record<string, unknown> | undefined,
	branch: BranchId,
	now = Date.now()
): Promise<string | null> {
	if (typeof proof !== 'string' || proof.length > 160) return null;
	if (branch !== PILOT_BRANCH || url.origin !== STAGING_ORIGIN || url.pathname !== NOTIFY_PATH)
		return null;
	const outlet = outletForBranch(branch);
	if (!outlet || url.searchParams.size !== 1 || url.searchParams.get('outlet') !== outlet)
		return null;
	const secret =
		typeof env?.POS_ANDROID_WEB_INTAKE_KEY === 'string'
			? env.POS_ANDROID_WEB_INTAKE_KEY.trim()
			: '';
	if (!KEY_PATTERN.test(secret)) return null;
	const match = PROOF_PATTERN.exec(proof.trim());
	if (!match) return null;
	const [, orderId, rawReadyAt, sentSig] = match;
	const readyAt = Number(rawReadyAt);
	if (
		!WEB_ORDER_ID.test(orderId) ||
		!Number.isSafeInteger(readyAt) ||
		readyAt > now ||
		now - readyAt >= TTL_MS
	)
		return null;
	const message = `zpos-web-intake-v1\nPOST\n${url.origin}${url.pathname}\n${outlet}\n${orderId}\n${readyAt}`;
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
	const expectedSig = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, '0')
	).join('');
	return constantTimeEqual(sentSig, expectedSig) ? orderId : null;
}
