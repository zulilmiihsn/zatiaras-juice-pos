// Helper murni laporan: sidik data, rentang tanggal filter, dan format tampilan.
import { addDaysYmd, getMonthEndYmd, WITA_TIME_ZONE } from '$lib/utils/dateTime';
import type { BukuKasRecord, LaporanSummary } from '$lib/types/laporan';

export function computeReportFingerprint(
	reportData: {
		summary?: LaporanSummary;
		transactions?: BukuKasRecord[];
	},
	dateRange = ''
): string {
	const summaryData: LaporanSummary = reportData?.summary || {
		pendapatan: null,
		pengeluaran: null,
		saldo: null,
		labaKotor: null,
		pajak: null,
		labaBersih: null
	};
	const transactions = reportData?.transactions || [];
	const txLength = Array.isArray(transactions) ? transactions.length : 0;
	let totalNominal = 0,
		latestTs = '',
		paymentSignature = '',
		detailSignature = '';
	for (const tx of transactions) {
		totalNominal += Number(tx?.nominal ?? 0) || 0;
		const ts = String(tx?.waktu || tx?.created_at || '');
		if (ts > latestTs) latestTs = ts;
		paymentSignature += `|${tx?.id || ''}:${tx?.metode_bayar || ''}`;
		detailSignature += `|${tx?.id || ''}:${tx?.tipe || ''}:${tx?.jenis || ''}:${tx?.deskripsi || ''}`;
	}
	return [
		dateRange,
		Number(summaryData?.pendapatan || 0),
		Number(summaryData?.pengeluaran || 0),
		Number(summaryData?.saldo || 0),
		Number(summaryData?.labaKotor || 0),
		Number(summaryData?.pajak || 0),
		Number(summaryData?.labaBersih || 0),
		txLength,
		totalNominal,
		latestTs,
		paymentSignature,
		detailSignature
	].join('|');
}

export function calculateDateRange(
	type: string,
	start?: string,
	end?: string,
	month?: string,
	year?: string
) {
	if (!start && !end && !month && !year) return { startDate: '', endDate: '' };
	try {
		switch (type) {
			case 'harian':
				if (start) {
					const finalEnd = end || start;
					return start <= finalEnd
						? { startDate: start, endDate: finalEnd }
						: { startDate: finalEnd, endDate: start };
				}
				break;
			case 'mingguan':
				if (start) {
					return {
						startDate: start,
						endDate: addDaysYmd(start, 6)
					};
				}
				break;
			case 'bulanan':
				if (month && year) {
					const y = parseInt(year, 10);
					const m = parseInt(month, 10);
					if (isNaN(y) || isNaN(m) || m < 1 || m > 12) return { startDate: '', endDate: '' };
					const mStr = `${y}-${String(m).padStart(2, '0')}`;
					return {
						startDate: `${mStr}-01`,
						endDate: getMonthEndYmd(mStr)
					};
				}
				break;
			case 'tahunan':
				if (year) {
					const y = parseInt(year, 10);
					if (isNaN(y) || y < 1900 || y > 2100) return { startDate: '', endDate: '' };
					return { startDate: `${y}-01-01`, endDate: `${y}-12-31` };
				}
				break;
		}
	} catch {
		// Invalid filter state returns an empty range so callers can keep the current report.
	}
	return { startDate: '', endDate: '' };
}

export function getDeskripsiLaporan(item: BukuKasRecord): string {
	return item?.deskripsi?.trim() || item?.catatan?.trim() || '-';
}

const INDO_MONTHS = [
	'Januari',
	'Februari',
	'Maret',
	'April',
	'Mei',
	'Juni',
	'Juli',
	'Agustus',
	'September',
	'Oktober',
	'November',
	'Desember'
];

export function formatDate(dateString: string, _isEndDate = false): string {
	if (!dateString) return '';
	const clean = dateString.split('T')[0];
	const parts = clean.split('-');
	if (parts.length === 3) {
		const year = parts[0];
		const monthIdx = parseInt(parts[1], 10) - 1;
		const day = parseInt(parts[2], 10);
		if (!isNaN(day) && !isNaN(monthIdx) && monthIdx >= 0 && monthIdx <= 11) {
			return `${day} ${INDO_MONTHS[monthIdx]} ${year}`;
		}
	}
	try {
		const d = new Date(dateString);
		if (!isNaN(d.getTime())) {
			return d.toLocaleDateString('id-ID', {
				day: 'numeric',
				month: 'long',
				year: 'numeric',
				timeZone: WITA_TIME_ZONE
			});
		}
	} catch {
		// Intl fallback below returns the original date when locale formatting is unavailable.
	}
	return dateString;
}
