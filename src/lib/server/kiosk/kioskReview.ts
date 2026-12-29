import type { D1Database, DurableObjectStorage } from '@cloudflare/workers-types';
import type { BranchContext } from '../branchResolver';
import { hasCommittedCatat, prepareCatat } from '../catatLedger';
import { replayCoordinatedDeviceSale } from '../checkout/coordinatedSale';
import { DomainError } from '../domainError';
import { lookupSaleResolution } from './kioskSaleResolution';

/**
 * Read-only: reports whether the journal holds this exact entry from this cashier.
 * Accepted sale and Catat records are never deleted from the journal, so "absent" is authoritative.
 */
export async function lookupKioskReview(
	storage: Pick<DurableObjectStorage, 'get'>,
	database: () => D1Database,
	branch: BranchContext,
	userId: string,
	body: Record<string, unknown>
) {
	const active = await storage.get<{ id: string } | null>('shift:active');
	const shiftActive = (id: unknown) => Boolean(active && active.id === id);
	try {
		if (body.entry === undefined) {
			const replacement = await lookupSaleResolution(storage, branch, userId, body);
			if (replacement) return replacement;
			const lines = Array.isArray(body.lines) ? body.lines : [];
			const sale = await replayCoordinatedDeviceSale(storage, userId, body, lines);
			return sale
				? ({ status: 'recorded', receipt: sale.receipt, orderNumber: sale.orderNumber } as const)
				: ({ status: 'absent', shiftActive: shiftActive(body.shiftId) } as const);
		}
		const actor = { userId, username: '', role: 'kasir' } as const;
		const command = prepareCatat(branch, actor, body.entry);
		const saved = await storage.get<{ fingerprint: string; sequence: number }>(
			'shift:catat:' + command.entry.id
		);
		if (saved) {
			if (saved.fingerprint !== command.fingerprint) return { status: 'conflict' } as const;
			const confirmed = (await storage.get<number>('projection:ack')) ?? 0;
			return {
				status: 'recorded',
				entryId: command.entry.id,
				pendingSync: saved.sequence > confirmed
			} as const;
		}
		return (await hasCommittedCatat(database(), branch, command))
			? ({ status: 'recorded', entryId: command.entry.id, pendingSync: false } as const)
			: ({ status: 'absent', shiftActive: shiftActive(command.entry.id_sesi_toko) } as const);
	} catch (cause) {
		if (cause instanceof DomainError && cause.status < 500) return { status: 'conflict' } as const;
		throw cause;
	}
}
