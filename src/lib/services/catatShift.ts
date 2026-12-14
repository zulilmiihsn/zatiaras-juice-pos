import { selectedBranch } from '$lib/stores/selectedBranch.svelte';
import { readRecordsScope } from './offlineRecords';
import {
	CATAT_SHIFT_KEY,
	readActiveShift,
	readCashierShiftControl,
	readOwnerShiftControl,
	shiftMutationEpoch
} from './sesiTokoService';

type Scope = ReturnType<typeof readRecordsScope>;
const ttl = 30 * 60_000;
let request = 0;

export function sameCatatScope(a: Scope, b: Scope) {
	return (
		a === b ||
		Boolean(
			a &&
			b &&
			a.revision === b.revision &&
			a.userId === b.userId &&
			a.branch === b.branch &&
			a.role === b.role
		)
	);
}

/** A hint for local queuing only. The write authority always rechecks the original shift. */
export function cachedCatatShift(scope: Scope, now = Date.now()): string | undefined {
	if (!scope || !sameCatatScope(scope, readRecordsScope())) return;
	try {
		const saved = JSON.parse(localStorage.getItem(CATAT_SHIFT_KEY) ?? 'null');
		if (
			saved &&
			sameCatatScope(saved.scope, scope) &&
			Number.isSafeInteger(saved.at) &&
			saved.at <= now &&
			now - saved.at < ttl &&
			typeof saved.id === 'string' &&
			saved.id.trim()
		)
			return saved.id;
	} catch {
		// Missing or unavailable local storage cannot establish an active shift.
	}
}

/** A confirmed close is distinct from an unavailable or unauthorized shift. */
export async function resolveCatatShift(
	scope: Scope,
	cashier: boolean,
	localOnly = false
): Promise<{ id: string | null; localOnly: boolean } | undefined> {
	const local = () => {
		const id = cachedCatatShift(scope);
		return id ? { id, localOnly: true } : undefined;
	};
	if (localOnly || !navigator.onLine) return local();
	const epoch = selectedBranch.contextEpoch;
	const mutation = shiftMutationEpoch();
	const token = ++request;
	const at = Date.now();
	const current = () =>
		token === request &&
		epoch === selectedBranch.contextEpoch &&
		mutation === shiftMutationEpoch() &&
		sameCatatScope(scope, readRecordsScope());
	let unavailable = false;
	const onUnavailable = () => {
		unavailable = true;
	};
	const remember = (id: string | null) => {
		if (!scope) return;
		try {
			if (id) localStorage.setItem(CATAT_SHIFT_KEY, JSON.stringify({ scope, id, at }));
			else localStorage.removeItem(CATAT_SHIFT_KEY);
		} catch {
			// A live write can still use its freshly confirmed shift.
		}
	};
	const unknown = () => {
		if (unavailable) return local();
		// A rejection or malformed response must never resurrect a previously authorized shift.
		remember(null);
		return undefined;
	};
	const control = await (cashier
		? readCashierShiftControl(onUnavailable)
		: readOwnerShiftControl(onUnavailable));
	if (!current()) return;
	if (!control) return unknown();

	let id: string | null;
	if (control.source === 'kiosk') {
		if (cashier && scope && control.cashierIdentity?.userId !== scope.userId) return unknown();
		if (control.shift.state === 'open' && control.shift.id) id = control.shift.id;
		else if (control.shift.state === 'closed') id = null;
		else return unknown();
	} else {
		const active = await readActiveShift(onUnavailable);
		if (!current()) return;
		// A cashier without a paired kiosk session cannot use a lagging D1 projection.
		if (active === undefined || (active && 'kiosk_managed' in active && active.kiosk_managed))
			return unknown();
		id = active?.id ?? null;
	}
	remember(id);
	return { id, localOnly: false };
}
