import type { BranchContext } from '../branchResolver';
import { DomainError } from '../domainError';

export async function requestKioskOwner<T>(
	platform: App.Platform | undefined,
	branch: BranchContext,
	path: string,
	input: unknown,
	onUnconfirmed: string
): Promise<T> {
	const unavailable = () => new DomainError(503, onUnconfirmed);
	const hub = platform?.env.REALTIME_HUB;
	if (!hub) throw unavailable();
	const response = await hub
		.get(hub.idFromName(`cashier:${branch}`))
		.fetch(
			new Request(`https://cashier.internal${path}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ branch, input }),
				signal: AbortSignal.timeout(8000)
			})
		)
		.catch(() => {
			throw unavailable();
		});
	if ([400, 404, 409, 503].includes(response.status)) {
		const body = (await response.json().catch(() => null)) as { message?: string } | null;
		if (!body?.message) throw unavailable();
		throw new DomainError(response.status, body.message);
	}
	if (!response.ok) throw unavailable();
	return response.json();
}
