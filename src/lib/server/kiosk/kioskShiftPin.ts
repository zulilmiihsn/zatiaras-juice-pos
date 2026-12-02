import type { DurableObjectStorage } from '@cloudflare/workers-types';
import { hashPin, validateNewPin, verifyPinHash } from '../pinHash';

export const KIOSK_SHIFT_PIN = 'shift:pin-hash';
const PIN_BUDGET_KEY = 'shift:pin-budget';

/** Private owner recovery never changes a shift or enables an unprotected branch. */
export async function resetProtectedKioskShiftPin(
	storage: Pick<DurableObjectStorage, 'transaction'>,
	pin: unknown
) {
	if (typeof pin !== 'string' || validateNewPin(pin)) return { status: 'invalid' } as const;
	const hash = await hashPin(pin);
	return storage.transaction(async (tx) => {
		if ((await tx.get('shift:open-policy')) !== 'pin' || !(await tx.get(KIOSK_SHIFT_PIN)))
			return { status: 'conflict' } as const;
		await tx.put(KIOSK_SHIFT_PIN, hash);
		await tx.delete(PIN_BUDGET_KEY);
		return { status: 'reset' } as const;
	});
}

/** One persistent budget per branch, shared by all devices and login sessions. */
export async function authorizeKioskShift(
	storage: Pick<DurableObjectStorage, 'transaction'>,
	pin: unknown,
	now: number
) {
	const result = await storage.transaction(async (tx) => {
		const policy = await tx.get('shift:open-policy');
		if (policy === 'unlocked') return { unlocked: true } as const;
		if (policy !== 'pin') return null;
		const hash = await tx.get<string>(KIOSK_SHIFT_PIN);
		if (!hash || typeof pin !== 'string' || !/^\d{4}$/.test(pin)) return null;
		const current = await tx.get<{ until: number; attempts: number }>(PIN_BUDGET_KEY);
		const budget =
			current && current.until > now ? current : { until: now + 60 * 60_000, attempts: 0 };
		if (budget.attempts >= 20) return null;
		await tx.put(PIN_BUDGET_KEY, { ...budget, attempts: budget.attempts + 1 });
		return { hash } as const;
	});
	if (result?.unlocked) return 'unlocked';
	if (result?.hash && typeof pin === 'string' && (await verifyPinHash(pin, result.hash)))
		return result.hash;
	return null;
}
