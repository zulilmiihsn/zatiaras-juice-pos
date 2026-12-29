import { WITA_TIME_ZONE } from '$lib/utils/dateTime';

export function formatWaktu(iso: string): string {
	const date = new Date(iso);
	if (!Number.isFinite(date.getTime())) return '--:--';
	try {
		return new Intl.DateTimeFormat('id-ID', {
			hour: '2-digit',
			minute: '2-digit',
			timeZone: WITA_TIME_ZONE
		}).format(date);
	} catch {
		return '--:--';
	}
}

export function formatTanggal(iso: string): string {
	const date = new Date(iso);
	if (!Number.isFinite(date.getTime())) return '--';
	return new Intl.DateTimeFormat('id-ID', {
		day: 'numeric',
		month: 'short',
		year: 'numeric',
		timeZone: WITA_TIME_ZONE
	}).format(date);
}
