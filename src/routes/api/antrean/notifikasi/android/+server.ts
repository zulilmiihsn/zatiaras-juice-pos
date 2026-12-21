import { json } from '@sveltejs/kit';
import { requireAnyRole, requireAuthSession, requireSessionBranch } from '$lib/server/apiAuth';
import { readNotificationBody } from '$lib/server/orderNotifications/http';
import {
	applyStagePushRegistration,
	NATIVE_PUSH_HOST,
	stageNativePushConfigured
} from '$lib/server/nativeAndroidPush';
import type { RequestHandler } from './$types';

/** Normal middleware CSRF + web session; an offline kiosk permit does not enroll FCM. */
export const POST: RequestHandler = async (event) => {
	const env = event.platform?.env;
	if (
		event.url.protocol !== 'https:' ||
		event.url.hostname !== NATIVE_PUSH_HOST ||
		event.url.port !== '' ||
		event.url.search ||
		event.request.headers.get('origin') !== `https://${NATIVE_PUSH_HOST}` ||
		!stageNativePushConfigured(env)
	)
		return json({ ok: false }, { status: 404, headers: { 'Cache-Control': 'no-store' } });

	const user = requireAuthSession(event.locals);
	requireAnyRole(user.role, ['kasir']);
	const branch = requireSessionBranch(event.locals);
	const body = await readNotificationBody(event.request);
	return applyStagePushRegistration(env, branch, body, {
		actor: user.userId,
		session: user.id,
		expiresAt: user.expiresAt
	});
};
