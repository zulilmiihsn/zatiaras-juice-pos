import { del, get, keys, update } from 'idb-keyval';
import { orderQueueStore } from '$lib/utils/idbStores';
import type { OrderQueueItem } from '$lib/server/orderQueue/types';
import { isRecord } from './orderQueueCards';

interface QueueSnapshot {
	branch: string;
	userId: string;
	savedAt: number;
	items: OrderQueueItem[];
	pending_count: number;
}

const MAX_SNAPSHOT_ITEMS = 200;

function snapshotKey(branch: string, userId: string): string {
	return `antrean-snapshot:${branch.toLowerCase()}:${userId}`;
}

function normalizeSnapshot(raw: unknown, branch: string, userId: string): QueueSnapshot | null {
	if (!isRecord(raw)) return null;
	if (!Array.isArray(raw.items)) return null;
	const pending_count = Number(raw.pending_count);
	return {
		branch: typeof raw.branch === 'string' ? raw.branch : branch,
		userId: typeof raw.userId === 'string' ? raw.userId : userId,
		savedAt: Number(raw.savedAt) || 0,
		items: raw.items.slice(0, MAX_SNAPSHOT_ITEMS) as OrderQueueItem[],
		pending_count: Number.isFinite(pending_count) && pending_count >= 0 ? pending_count : 0
	};
}

export async function saveQueueSnapshot(
	branch: string,
	userId: string,
	items: OrderQueueItem[],
	pending_count: number,
	options: { isCurrent?: () => boolean } = {}
): Promise<void> {
	const snapshot: QueueSnapshot = {
		branch: branch.toLowerCase(),
		userId,
		savedAt: Date.now(),
		items: items.slice(0, MAX_SNAPSHOT_ITEMS),
		pending_count
	};
	await update<unknown>(
		snapshotKey(branch, userId),
		(previous) => {
			if (options.isCurrent && !options.isCurrent()) return previous;
			return snapshot;
		},
		orderQueueStore
	);
}

export async function loadQueueSnapshot(
	branch: string,
	userId: string
): Promise<QueueSnapshot | null> {
	try {
		const raw = await get<unknown>(snapshotKey(branch, userId), orderQueueStore);
		if (!raw) return null;
		const snapshot = normalizeSnapshot(raw, branch, userId);
		if (!snapshot) {
			await del(snapshotKey(branch, userId), orderQueueStore);
			return null;
		}
		if (snapshot.branch.toLowerCase() !== branch.toLowerCase() || snapshot.userId !== userId) {
			return null;
		}
		return snapshot;
	} catch {
		return null;
	}
}

export async function clearOtherQueueSnapshots(
	currentBranch: string,
	currentUserId: string
): Promise<void> {
	try {
		const allKeys = await keys(orderQueueStore);
		await Promise.all(
			allKeys
				.filter((k): k is string => typeof k === 'string' && k.startsWith('antrean-snapshot:'))
				.filter((k) => k !== snapshotKey(currentBranch, currentUserId))
				.map((k) => del(k, orderQueueStore).catch(() => {}))
		);
	} catch {
		// best-effort
	}
}
