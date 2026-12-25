export function webOrderIdFromKey(key: string): string | null {
	return /^(?:web-|kiosk:web:)(ZT-[A-Z2-9]{6})$/.exec(key)?.[1] ?? null;
}
