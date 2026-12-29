import { get, update } from 'idb-keyval';
import { orderQueueStore } from '$lib/utils/idbStores';
import type { PreparationState, TransitionOrderResult } from '$lib/server/orderQueue/types';
import { type UiOrderItem, type UiOrder, isRecord, toUiItem } from './orderQueueCards';

export type OrderTarget = PreparationState;

export interface StatusIntentOperation {
	idempotency_key: string;
	intent_id: string;
	target: OrderTarget;
	expected_revision: number;
	updated_at: number;
}

export interface StatusIntent {
	branch: string;
	idempotency_key: string;
	target: OrderTarget;
	expected_revision: number;
	userId: string;
	updated_at: number;
	intent_id?: string;
	card?: UiOrder;
	in_flight?: StatusIntentOperation;
}

const MAX_INTENTS_PER_BRANCH = 200;

function intentsKey(branch: string): string {
	return `antrean-intents:${branch.toLowerCase()}`;
}

export function isOrderTarget(value: unknown): value is OrderTarget {
	return value === 'pending' || value === 'processing' || value === 'done';
}

export const STATUS_STORAGE_MESSAGE =
	'Penyimpanan perubahan status tidak dapat dibaca. Coba lagi tanpa menghapus data perangkat.';

export function normalizeCard(raw: unknown, key: string): UiOrder | undefined {
	if (
		!isRecord(raw) ||
		raw.idempotency_key !== key ||
		typeof raw.transaction_id !== 'string' ||
		!raw.transaction_id ||
		typeof raw.waktu !== 'string' ||
		!Number.isFinite(Date.parse(raw.waktu)) ||
		!isOrderTarget(raw.preparation_state) ||
		!Number.isInteger(raw.preparation_revision) ||
		Number(raw.preparation_revision) < 0 ||
		!Array.isArray(raw.items)
	)
		return undefined;
	const items = raw.items
		.slice(0, 100)
		.map(toUiItem)
		.filter((item): item is UiOrderItem => item !== null);
	if (!items.length) return undefined;
	return {
		idempotency_key: key,
		buku_kas_id: typeof raw.buku_kas_id === 'string' ? raw.buku_kas_id.slice(0, 120) : null,
		transaction_id: raw.transaction_id.slice(0, 120),
		nominal:
			typeof raw.nominal === 'number' && Number.isFinite(raw.nominal) && raw.nominal >= 0
				? raw.nominal
				: null,
		nomor_harian:
			typeof raw.nomor_harian === 'number' &&
			Number.isSafeInteger(raw.nomor_harian) &&
			raw.nomor_harian > 0
				? raw.nomor_harian
				: null,
		nama_pelanggan: typeof raw.nama_pelanggan === 'string' ? raw.nama_pelanggan.slice(0, 60) : null,
		waktu: raw.waktu,
		preparation_state: raw.preparation_state,
		preparation_revision: Number(raw.preparation_revision),
		preparation_completed_at:
			typeof raw.preparation_completed_at === 'string' &&
			Number.isFinite(Date.parse(raw.preparation_completed_at))
				? raw.preparation_completed_at
				: null,
		items,
		...(raw.production === 'coordinator' || raw.production === 'device'
			? {
					production: raw.production,
					sequence: typeof raw.sequence === 'number' ? raw.sequence : undefined
				}
			: {}),
		unsynced: raw.unsynced === true
	};
}

function normalizeOperation(raw: unknown, key: string): StatusIntentOperation | null {
	if (
		!isRecord(raw) ||
		raw.idempotency_key !== key ||
		typeof raw.intent_id !== 'string' ||
		!raw.intent_id ||
		!isOrderTarget(raw.target) ||
		typeof raw.expected_revision !== 'number' ||
		!Number.isSafeInteger(raw.expected_revision) ||
		raw.expected_revision < 0 ||
		typeof raw.updated_at !== 'number' ||
		!Number.isFinite(raw.updated_at) ||
		raw.updated_at <= 0
	)
		return null;
	return {
		idempotency_key: key,
		intent_id: raw.intent_id,
		target: raw.target,
		expected_revision: raw.expected_revision,
		updated_at: raw.updated_at
	};
}

function normalizeIntents(raw: unknown, branch: string): StatusIntent[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) throw new Error(STATUS_STORAGE_MESSAGE);
	return raw.map((value: unknown) => {
		if (!isRecord(value)) throw new Error(STATUS_STORAGE_MESSAGE);
		const key = value.idempotency_key;
		if (
			typeof key !== 'string' ||
			key.length < 8 ||
			key.length > 120 ||
			typeof value.branch !== 'string' ||
			value.branch.toLowerCase() !== branch.toLowerCase() ||
			typeof value.userId !== 'string' ||
			!isOrderTarget(value.target) ||
			typeof value.expected_revision !== 'number' ||
			!Number.isSafeInteger(value.expected_revision) ||
			value.expected_revision < 0 ||
			typeof value.updated_at !== 'number' ||
			!Number.isFinite(value.updated_at) ||
			value.updated_at <= 0 ||
			(value.intent_id !== undefined && (typeof value.intent_id !== 'string' || !value.intent_id))
		) {
			throw new Error(STATUS_STORAGE_MESSAGE);
		}
		const flight =
			value.in_flight === undefined ? undefined : normalizeOperation(value.in_flight, key);
		if (flight === null) throw new Error(STATUS_STORAGE_MESSAGE);
		return {
			branch: branch.toLowerCase(),
			idempotency_key: key,
			target: value.target,
			expected_revision: value.expected_revision,
			userId: value.userId,
			updated_at: value.updated_at,
			intent_id: value.intent_id as string | undefined,
			card: normalizeCard(value.card, key),
			in_flight: flight
		};
	});
}

function matchesOperation(
	current: StatusIntentOperation | undefined,
	sent: StatusIntentOperation
): boolean {
	return (
		!!current &&
		current.idempotency_key === sent.idempotency_key &&
		current.intent_id === sent.intent_id &&
		current.target === sent.target &&
		current.expected_revision === sent.expected_revision &&
		current.updated_at === sent.updated_at
	);
}

function desiredIsSent(current: StatusIntent, sent: StatusIntentOperation): boolean {
	return (
		current.intent_id === sent.intent_id &&
		current.target === sent.target &&
		current.expected_revision === sent.expected_revision &&
		current.updated_at === sent.updated_at
	);
}

export async function saveStatusIntent(intent: {
	branch: string;
	idempotency_key: string;
	target: OrderTarget;
	expected_revision: number;
	userId: string;
	card?: UiOrder;
}): Promise<StatusIntent> {
	const record = normalizeIntents(
		[{ ...intent, intent_id: crypto.randomUUID(), updated_at: Date.now() }],
		intent.branch
	)[0];
	await update<unknown>(
		intentsKey(intent.branch),
		(raw) => {
			const list = normalizeIntents(raw, intent.branch);
			const index = list.findIndex((item) => item.idempotency_key === record.idempotency_key);
			if (index < 0) {
				if (list.length >= MAX_INTENTS_PER_BRANCH)
					throw new Error(
						'Terlalu banyak perubahan status belum tersinkron. Sinkronkan dulu lalu coba lagi.'
					);
				list.push(record);
			} else {
				record.in_flight = list[index].in_flight;
				list[index] = record;
			}
			return list;
		},
		orderQueueStore
	);
	return record;
}

export async function loadStatusIntents(branch: string): Promise<StatusIntent[]> {
	return normalizeIntents(await get<unknown>(intentsKey(branch), orderQueueStore), branch);
}

export async function stageStatusIntent(
	branch: string,
	idempotencyKey: string,
	userId?: string
): Promise<StatusIntentOperation | null> {
	let staged: StatusIntentOperation | null = null;
	await update<unknown>(
		intentsKey(branch),
		(raw) => {
			const list = normalizeIntents(raw, branch);
			const current = list.find((item) => item.idempotency_key === idempotencyKey);
			if (!current || (userId !== undefined && current.userId !== userId)) return list;
			if (!current.in_flight) {
				current.intent_id ??= crypto.randomUUID();
				current.in_flight = {
					idempotency_key: current.idempotency_key,
					intent_id: current.intent_id,
					target: current.target,
					expected_revision: current.expected_revision,
					updated_at: current.updated_at
				};
			}
			staged = current.in_flight;
			return list;
		},
		orderQueueStore
	);
	return staged;
}

export async function acknowledgeStatusIntent(
	branch: string,
	sent: StatusIntentOperation,
	result: TransitionOrderResult
): Promise<void> {
	await update<unknown>(
		intentsKey(branch),
		(raw) => {
			const list = normalizeIntents(raw, branch);
			return list.filter((current) => {
				if (
					current.idempotency_key !== sent.idempotency_key ||
					!matchesOperation(current.in_flight, sent)
				)
					return true;
				if (desiredIsSent(current, sent)) return false;
				delete current.in_flight;
				const revision = result.preparation_revision;
				if (
					current.expected_revision === sent.expected_revision &&
					(revision === sent.expected_revision + 1 ||
						(result.idempotent && revision === sent.expected_revision))
				) {
					current.expected_revision = revision;
					if (current.card) {
						current.card.preparation_state = result.preparation_state;
						current.card.preparation_revision = revision;
						current.card.preparation_completed_at = result.preparation_completed_at;
					}
				}
				return true;
			});
		},
		orderQueueStore
	);
}

export async function rejectStagedStatusIntent(
	branch: string,
	sent: StatusIntentOperation
): Promise<boolean> {
	let resolved = false;
	await update<unknown>(
		intentsKey(branch),
		(raw) =>
			normalizeIntents(raw, branch).filter((current) => {
				if (
					current.idempotency_key !== sent.idempotency_key ||
					!matchesOperation(current.in_flight, sent)
				)
					return true;
				resolved = true;
				if (desiredIsSent(current, sent)) return false;
				delete current.in_flight;
				return true;
			}),
		orderQueueStore
	);
	return resolved;
}

export async function removeStatusIntent(
	branch: string,
	idempotency_key: string,
	onlyIf?: {
		target?: OrderTarget;
		updated_at?: number;
		intent_id?: string;
		expected_revision?: number;
	}
): Promise<boolean> {
	let removed = false;
	await update<unknown>(
		intentsKey(branch),
		(raw) =>
			normalizeIntents(raw, branch).filter((current) => {
				if (current.idempotency_key !== idempotency_key || current.in_flight) return true;
				if (onlyIf) {
					if (
						(onlyIf.intent_id && current.intent_id !== onlyIf.intent_id) ||
						(!onlyIf.intent_id && current.intent_id !== undefined) ||
						(onlyIf.target !== undefined && current.target !== onlyIf.target) ||
						(onlyIf.updated_at !== undefined && current.updated_at !== onlyIf.updated_at) ||
						(onlyIf.expected_revision !== undefined &&
							current.expected_revision !== onlyIf.expected_revision)
					)
						return true;
					if (
						!onlyIf.intent_id &&
						(onlyIf.target === undefined ||
							onlyIf.updated_at === undefined ||
							onlyIf.expected_revision === undefined)
					)
						return true;
				}
				removed = true;
				return false;
			}),
		orderQueueStore
	);
	return removed;
}
