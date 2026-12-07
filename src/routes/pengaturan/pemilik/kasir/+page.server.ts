import { redirect } from '@sveltejs/kit';
import { requireSessionBranch } from '$lib/server/apiAuth';
import { requirePageSession } from '$lib/server/pageAuth';
import { kioskPilotEnvironment } from '$lib/server/kiosk/kioskLoginPolicy';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, platform }) => {
	const session = requirePageSession(locals);
	if (session.role !== 'pemilik') redirect(303, '/unauthorized');
	const branch = requireSessionBranch(locals);
	return {
		kioskBranch: branch,
		kioskPilot: kioskPilotEnvironment(platform?.env, branch)
	};
};
