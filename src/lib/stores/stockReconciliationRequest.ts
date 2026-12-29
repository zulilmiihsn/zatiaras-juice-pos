// Request rekonsiliasi stok berbatas waktu, pesan galatnya, dan format waktu antrean.
import { fetchWithCsrfRetry } from '$lib/utils/csrf';

const REQUEST_TIMEOUT_MS = 30000;

export function isTimeoutError(error: unknown): boolean {
	return error instanceof Error && error.message === 'REQUEST_TIMEOUT';
}

export async function fetchReconTimeout(input: string, init: RequestInit): Promise<Response> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		return await Promise.race([
			fetchWithCsrfRetry(input, init),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error('REQUEST_TIMEOUT')), REQUEST_TIMEOUT_MS);
			})
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export function timeoutMessage(): string {
	return 'Jaringan lambat atau respons hilang. Periksa koneksi, muat ulang bila perlu, lalu coba lagi.';
}

export function reconErrorMessage(error: unknown, fallback: string): string {
	if (isTimeoutError(error)) return timeoutMessage();
	return error instanceof Error ? error.message : fallback;
}

export function formatQueuedAt(value: number): string {
	try {
		return new Date(value).toLocaleString('id-ID', {
			day: '2-digit',
			month: 'short',
			hour: '2-digit',
			minute: '2-digit'
		});
	} catch {
		return String(value);
	}
}
