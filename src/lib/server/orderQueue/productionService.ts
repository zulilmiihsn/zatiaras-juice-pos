import { branchContext, getD1Database, type BranchContext } from '../branchResolver';
import { DomainError } from '../domainError';
import { kioskPilotEnvironment } from '../kiosk/kioskLoginPolicy';
import { transitionOrderPreparation } from './useCase';
import type { ProductionPage } from '../../utils/productionOrders';
import type { finishProduction } from '../kiosk/kioskProduction';
import type { TransitionOrderResult } from './types';
import { readKioskSession, type getCashierScope } from '../kiosk/kioskSession';
import type { Cookies } from '@sveltejs/kit';

async function requestProduction<T>(
	platform: App.Platform | undefined,
	branch: BranchContext,
	command: Record<string, unknown>
): Promise<T> {
	const hub = platform?.env.REALTIME_HUB;
	if (!hub || !kioskPilotEnvironment(platform?.env, branch))
		throw new DomainError(503, 'Koordinator belum tersedia.');
	const response = await hub.get(hub.idFromName('cashier:' + branch)).fetch(
		new Request('https://cashier.internal/production', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ ...command, branch }),
			signal: AbortSignal.timeout(5000)
		})
	);
	if (!response.ok) throw new DomainError(503, 'Antrean koordinator belum tersedia.');
	return (await response.json()) as T;
}

export async function listProduction(
	platform: App.Platform | undefined,
	branch: BranchContext,
	before?: string | null
) {
	if (!kioskPilotEnvironment(platform?.env, branch)) return { orders: [], before: null };
	const result = await requestProduction<ProductionPage>(platform, branch, {
		action: 'list',
		before
	});
	if (!Array.isArray(result.orders))
		throw new DomainError(503, 'Antrean koordinator belum tersedia.');
	return result;
}

export async function completeProduction(
	platform: App.Platform | undefined,
	branch: BranchContext,
	userId: string,
	body: Record<string, unknown>
): Promise<TransitionOrderResult> {
	const key = body.idempotency_key;
	if (
		typeof key !== 'string' ||
		!/^kiosk:[-\w]{8,114}$/.test(key) ||
		body.target !== 'done' ||
		body.expected_revision !== 0
	)
		throw new DomainError(400, 'Perintah produksi tidak valid.');
	const result = await requestProduction<Awaited<ReturnType<typeof finishProduction>>>(
		platform,
		branch,
		{
			action: 'finish',
			id: key.slice(6),
			actor: userId,
			sequence: body.sequence
		}
	);
	if (result.state === 'prepared')
		return {
			idempotency_key: key,
			transaction_id: key,
			preparation_state: 'done',
			preparation_revision: 1,
			preparation_completed_at: result.prepared.at,
			preparation_completed_by: result.prepared.by,
			idempotent: result.replay
		};
	if (result.state !== 'projected')
		throw new DomainError(503, 'Pesanan menunggu konfirmasi koordinator.');
	// The order reached D1 while the operator was looking at a provisional card.
	return transitionOrderPreparation(
		getD1Database(platform?.env, branch),
		branch,
		{ userId, role: 'kasir' },
		{ idempotency_key: key, target: 'done', expected_revision: 0 },
		platform
	);
}

export async function deviceProduction(
	platform: App.Platform | undefined,
	cookies: Cookies,
	scope: NonNullable<ReturnType<typeof getCashierScope>>,
	url: URL,
	command?: unknown
) {
	const session = await readKioskSession(platform, cookies, scope, true);
	if (!session) throw new DomainError(401, 'Sesi kasir berakhir.');
	if (
		session.branch !== url.searchParams.get('branch') ||
		session.userId !== url.searchParams.get('user')
	)
		throw new DomainError(403, 'Identitas kasir tidak sesuai.');
	const branch = branchContext(session.branch);
	if (command === undefined)
		return listProduction(platform, branch, url.searchParams.get('before'));
	if (!command || typeof command !== 'object' || Array.isArray(command))
		throw new DomainError(400, 'Perintah produksi tidak valid.');
	return completeProduction(platform, branch, session.userId, command as Record<string, unknown>);
}
