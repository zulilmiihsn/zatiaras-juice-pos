import { DOTS_PER_MM, type JobVerdict, type Mtp2Job } from '$lib/dev/printerSim/mtp2';
import type { LinkStats } from '$lib/dev/printerSim/transports';

export type SimCheck = { level: 'ok' | 'warn' | 'fail' | 'wait'; text: string };

export const STATUS_LABEL: Record<string, string> = {
	idle: 'Siap',
	printing: 'Mencetak',
	starved: 'Menunggu data',
	'paper-out': 'Kertas habis',
	overheat: 'Kepala panas',
	off: 'Mati'
};

export const LEVEL_ICON = { ok: '✔', warn: '⚠', fail: '✖', wait: '…' };

export function buildPrinterChecks(params: {
	appResult: { ok: boolean; message: string } | null;
	runJobs: Mtp2Job[];
	runStart: number;
	busy: boolean;
	stats: LinkStats | null;
	verdict: JobVerdict | null;
}): SimCheck[] {
	const { appResult, runJobs, runStart, busy, stats, verdict } = params;
	const out: SimCheck[] = [];
	if (appResult)
		out.push({ level: appResult.ok ? 'ok' : 'fail', text: `App: ${appResult.message}` });
	const job = runJobs[0];
	if (!job) {
		// Intent and server hand off and return at once; the helper starts sending later.
		const handingOff = appResult?.ok && performance.now() - runStart < 10_000;
		if (busy || handingOff) out.push({ level: 'wait', text: 'Menunggu data sampai di printer…' });
		else if (appResult)
			out.push({
				level: appResult.ok ? 'fail' : 'warn',
				text: 'Printer tidak menerima satu byte pun.'
			});
		return out;
	}
	if (runJobs.length > 1)
		out.push({
			level: 'fail',
			text: `Printer menerima ${runJobs.length} pekerjaan dari satu klik (cetak dobel).`
		});
	if (stats?.channel === 'BLE')
		out.push(
			stats.largestWrite <= 20 && stats.violations === 0
				? {
						level: 'ok',
						text: `BLE: ${stats.writes} tulis, terbesar ${stats.largestWrite} byte (≤ 20).`
					}
				: { level: 'fail', text: `BLE: ${stats.violations} tulis melebihi 20 byte.` }
		);
	const unknown = job.commands.get('tidak dikenal') ?? 0;
	const textLines = job.commands.get('teks') ?? 0;
	out.push(
		unknown
			? { level: 'fail', text: `${unknown} byte tak dikenal MTP-II.` }
			: {
					level: 'ok',
					text: `Semua byte adalah perintah ESC/POS yang dikenal MTP-II${textLines ? ` (${textLines} baris teks font printer)` : ''}.`
				}
	);
	if (job.commands.get('GS V'))
		out.push({
			level: 'warn',
			text: 'GS V (potong) diabaikan: MTP-II tanpa pemotong, kertas disobek.'
		});
	for (const e of job.events.filter((e) => e.kind !== 'command').slice(0, 6))
		out.push({ level: e.kind === 'error' ? 'fail' : 'warn', text: e.message });
	out.push(
		job.bytesDropped
			? { level: 'fail', text: `${job.bytesDropped} byte hilang karena buffer penuh.` }
			: { level: 'ok', text: `Tidak ada byte hilang (${job.bytesReceived} byte diterima).` }
	);
	if (job.stalls)
		out.push({
			level: 'warn',
			text: `Motor berhenti-jalan ${job.stalls}× karena data telat; terlihat sebagai garis samar.`
		});
	if (!verdict) {
		out.push({
			level: 'wait',
			text: job.finishedAt === null ? 'Printer masih bekerja…' : 'Menghitung…'
		});
		return out;
	}
	out.push(
		verdict.mismatchedRows === 0
			? {
					level: 'ok',
					text: `Hasil kertas sama titik demi titik dengan gambar app (${verdict.matchedRows} baris).`
				}
			: {
					level: 'fail',
					text: `${verdict.mismatchedRows} baris berbeda dari gambar app, mulai baris ${verdict.firstMismatch} (${((verdict.firstMismatch ?? 0) / DOTS_PER_MM).toFixed(1)} mm).`
				}
	);
	if (verdict.fadedRows)
		out.push({ level: 'warn', text: `${verdict.fadedRows} baris pudar (baterai/panas).` });
	out.push(
		verdict.contentBelowTearRows
			? {
					level: 'fail',
					text: `Baris terakhir masih ${(verdict.contentBelowTearRows / DOTS_PER_MM).toFixed(1)} mm di bawah gigi sobek: ikut terpotong.`
				}
			: { level: 'ok', text: 'Isi struk sudah melewati gigi sobek saat selesai.' }
	);
	return out;
}
