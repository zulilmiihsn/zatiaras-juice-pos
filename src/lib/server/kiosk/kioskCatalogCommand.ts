import type { BranchContext } from '../branchResolver';
import { DomainError } from '../domainError';
import { toRequiredId } from './kioskCatalogParse';
import {
	checkRecipeProjection,
	recordKioskCatalogCommand,
	type KioskCatalogStorage
} from './kioskCatalogRecord';
import { requestKioskOwner } from './kioskOwnerClient';

export const OWNER_KIOSK_CATALOG = '/owner/catalog';

export async function handleOwnerKioskCatalogRequest(
	storage: KioskCatalogStorage,
	input: unknown,
	alarmAt: number | undefined,
	drain: () => Promise<void>
): Promise<Response> {
	try {
		if (
			input &&
			typeof input === 'object' &&
			'action' in input &&
			input.action === 'recipe_status'
		) {
			const id = toRequiredId('produk_id' in input ? input.produk_id : undefined, 'produk_id');
			const latest = await checkRecipeProjection(storage, id);
			return Response.json(
				{ ok: true, recipe_version: latest?.version ?? null },
				{ headers: { 'cache-control': 'no-store' } }
			);
		}
		const { sequence } = await recordKioskCatalogCommand(
			storage,
			input,
			new Date().toISOString(),
			alarmAt
		);
		try {
			await drain();
		} catch {
			// Catalog change is durable in DO outbox; alarm retries ordered D1 projection.
		}
		const ack = (await storage.get<number>('projection:ack')) ?? 0;
		return Response.json(
			{ ok: true, sequence, pending_sync: sequence > ack },
			{ headers: { 'cache-control': 'no-store' } }
		);
	} catch (cause) {
		if (cause instanceof DomainError)
			return Response.json({ message: cause.message }, { status: cause.status });
		return Response.json(
			{ message: 'Perubahan katalog belum terkonfirmasi. Coba lagi sebentar.' },
			{ status: 503 }
		);
	}
}

export async function requestKioskCatalogCommand(
	platform: App.Platform | undefined,
	branch: BranchContext,
	command: Record<string, unknown>
): Promise<{ ok: true; pending_sync: boolean; sequence: number }> {
	const result = await requestKioskOwner<{
		ok?: unknown;
		pending_sync?: unknown;
		sequence?: number;
	}>(
		platform,
		branch,
		OWNER_KIOSK_CATALOG,
		command,
		'Perubahan katalog cabang belum dapat dikonfirmasi. Coba lagi sebentar.'
	);
	if (
		result?.ok !== true ||
		(command.action === 'recipe' &&
			(typeof result.pending_sync !== 'boolean' ||
				!Number.isSafeInteger(result.sequence) ||
				(result.sequence ?? 0) <= 0))
	) {
		throw new DomainError(503, 'Perubahan katalog cabang belum terkonfirmasi.');
	}
	return { ok: true, pending_sync: result.pending_sync === true, sequence: result.sequence ?? 0 };
}
