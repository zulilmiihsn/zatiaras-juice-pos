import { requireSessionBranch } from '$lib/server/apiAuth';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
	const branch = locals.authSession?.role === 'pemilik' ? requireSessionBranch(locals) : null;
	return {
		kioskBranch: branch
	};
};
