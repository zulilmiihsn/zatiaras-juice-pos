import { fetchWithCsrfRetry } from '$lib/utils/csrf';

export interface ArchivePreview {
	counts: { buku_kas: number; transaksi_kasir: number };
	pending_orders: number;
}

export interface ArchivePart {
	jobId: string;
	filename: string;
}

export interface ArchiveChunkResponse {
	resumed?: boolean;
	parts?: ArchivePart[];
	count?: number;
	partial?: boolean;
	interrupted?: string;
	message?: string;
	filename?: string;
	job_id?: string;
	[key: string]: unknown;
}

export async function previewArchiveRange(from: string, through: string): Promise<ArchivePreview> {
	const response = await fetch(`/api/archive?${new URLSearchParams({ from, through })}`);
	const data = (await response.json()) as ArchivePreview & { message?: string };
	if (!response.ok) throw new Error(data.message || 'Gagal memeriksa periode arsip');
	return data;
}

export async function downloadArchiveJob(jobId: string): Promise<string> {
	const csrf = await fetch('/api/csrf').then((r) => (r.ok ? r.json() : null));
	const res = await fetch(`/api/archive/download?job_id=${encodeURIComponent(jobId)}`, {
		headers: csrf?.token ? { 'X-CSRF-Token': csrf.token } : {}
	});
	if (!res.ok) throw new Error('Unduhan arsip gagal. Coba lagi.');
	return res.text();
}

export async function executeArchiveChunk(range: {
	from: string;
	through: string;
}): Promise<ArchiveChunkResponse> {
	const res = await fetchWithCsrfRetry('/api/archive', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(range)
	});
	const data = (await res.json()) as ArchiveChunkResponse;
	if (!res.ok) throw new Error(data?.message || 'Gagal mengarsipkan');
	return data;
}
