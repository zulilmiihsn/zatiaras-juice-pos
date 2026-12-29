import type { BranchContext } from '../branchResolver';
import { readWebOrdersConfig, setWebOrderState } from './client';
import { outletForBranch } from './mapping';
import {
	WebOrderError,
	type FetchLike,
	type WebOrderState,
	type WebSaleReceipt,
	type WebOrdersConfig
} from './types';

export interface WebOrderDeps {
	fetchImpl?: FetchLike;
}

export type Env = Record<string, unknown> | undefined;

export function setup(
	platform: App.Platform | undefined,
	branch: BranchContext
): { config: WebOrdersConfig; outletId: string } | null {
	const config = readWebOrdersConfig(platform?.env as Env);
	const outletId = outletForBranch(branch);
	return config && outletId ? { config, outletId } : null;
}

export function requireSetup(platform: App.Platform | undefined, branch: BranchContext) {
	const ready = setup(platform, branch);
	if (!ready) throw new WebOrderError(503, 'Pesanan web belum tersambung untuk cabang ini');
	return ready;
}

/** Kerja tambahan yang tidak boleh menggagalkan respons utama (sinkron status ke situs pesan). */
export function scheduleBestEffort(
	platform: App.Platform | undefined,
	label: string,
	task: () => Promise<void>
): Promise<void> {
	const run = task().catch((error: unknown) => {
		console.warn(`[web-orders] ${label} gagal (best-effort)`, error);
	});
	platform?.context?.waitUntil(run);
	return run;
}

export async function pushStates(
	config: WebOrdersConfig,
	outletId: string,
	id: string,
	states: WebOrderState[],
	fetchImpl: FetchLike | undefined,
	nomorHarian?: number | null,
	sale?: WebSaleReceipt
): Promise<void> {
	for (const to of states) {
		// Web acknowledges already-applied progress with 200. A conflict can instead mean a refund.
		const state = await setWebOrderState(
			config,
			outletId,
			id,
			to,
			fetchImpl,
			to === 'CONFIRMED' ? nomorHarian : undefined,
			to === 'CONFIRMED' ? sale : undefined
		);
		if (state === 'illegal')
			throw new WebOrderError(409, 'Status pesanan berbeda. Periksa pembayaran di situs pesanan.');
		if (state === 'not_found')
			throw new WebOrderError(404, 'Pesanan tidak ditemukan di situs pesan');
		if (state === 'closed')
			throw new WebOrderError(410, 'Pesanan web sudah kedaluwarsa atau dibatalkan');
	}
}

/** Status situs pesan yang seharusnya bagi pesanan yang sudah menjadi penjualan POS. */
export function statesFromHeader(header: {
	preparation_state: string | null;
	preparation_started_at: string | null;
}): WebOrderState[] {
	if (header.preparation_state === 'done') return ['CONFIRMED', 'PREPARING', 'READY'];
	if (header.preparation_started_at) return ['CONFIRMED', 'PREPARING'];
	return ['CONFIRMED'];
}
