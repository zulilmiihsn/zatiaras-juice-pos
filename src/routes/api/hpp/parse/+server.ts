import { json } from '@sveltejs/kit';
import { apiKitError, httpErrorFromDomain, parseBody } from '$lib/server/resourceRouteHelpers';
import { env } from '$env/dynamic/private';
import { requireAnyRole, requireAuthSession } from '$lib/server/apiAuth';
import { HppParseError, hppBranchDb, parseHppText } from '$lib/server/hppParseUseCase';
import { resolveAiModel } from '$lib/server/aiGateway';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, platform }) => {
	const session = requireAuthSession(locals);
	requireAnyRole(session.role, ['pemilik']);
	const body = (await parseBody(request)) as { text?: string } | null;
	const text = String(body?.text || '').trim();
	if (!text) return json({ ok: true, source: 'ai', items: [] });

	const apiKey =
		((platform?.env as Record<string, unknown> | undefined)?.OPENROUTER_API_KEY as string) ||
		env.OPENROUTER_API_KEY;
	if (!apiKey) {
		throw apiKitError(
			503,
			'AI belum aktif. Minta pemilik mengisi kunci AI atau input bahan manual.'
		);
	}

	try {
		const { rawDb } = hppBranchDb(
			platform?.env as Record<string, unknown> | undefined,
			session.branch
		);
		const items = await parseHppText({
			rawDb,
			session: { userId: session.userId, role: session.role, branch: session.branch ?? '' },
			text,
			apiKey,
			platform,
			clientSignal: request.signal,
			// Override sama dengan /api/aichat; hanya model :free yang dipakai.
			model: resolveAiModel(
				(platform?.env as Record<string, unknown> | undefined)?.AI_MODEL as string | undefined,
				(platform?.env as Record<string, unknown> | undefined)?.OPENROUTER_MODEL as
					string | undefined,
				env.AI_MODEL,
				env.OPENROUTER_MODEL
			)
		});
		return json({ ok: true, source: 'ai', items });
	} catch (error) {
		if (error instanceof HppParseError) {
			if (error.code === 'RATE_LIMITED') {
				throw apiKitError(429, error.message, 'RATE_LIMITED');
			}
			if (error.code === 'RATE_LIMITER_UNAVAILABLE') {
				throw apiKitError(503, error.message, 'RATE_LIMITER_UNAVAILABLE');
			}
			if (error.code === 'EMPTY_RESULT') {
				throw apiKitError(422, error.message, 'VALIDATION_ERROR');
			}
			throw apiKitError(502, error.message, 'SERVER_ERROR');
		}
		httpErrorFromDomain(error);
	}
};
