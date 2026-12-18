import { isKasirRole } from '$lib/utils/roles';
import {
	validateNumber,
	validateText,
	validateTime,
	trimInput,
	validateIncomeExpense
} from '$lib/utils/validation';
import { securityUtils } from '$lib/utils/security';
import { getNowWita, getTodayWita, witaToUtcISO, witaToUtcRange } from '$lib/utils/dateTime';
import { formatRupiah } from '$lib/utils/currency';
import { userRole } from '$lib/stores/userRole.svelte';
import { hydrateSessionRole } from '$lib/services/sessionService';
import { addPendingTransaction, getPendingTransactions } from '$lib/utils/offline';
import { DataApiError, dbGet, dbPost } from '$lib/services/dataApiClient';
import {
	captureOfflineRecords,
	readOfflineRecords,
	readRecordsScope
} from '$lib/services/offlineRecords';
import { resolveCatatShift, sameCatatScope } from '$lib/services/catatShift';
import { pendingNeedsAttention } from '$lib/utils/offlineQueue';
import { cacheOrchestrator } from '$lib/utils/cacheOrchestrator';
import { showToast } from '$lib/stores/toastState.svelte';
import type { NotifModalType } from '$lib/types';

interface CatatRecentTransaction {
	id?: string;
	tipe: 'in' | 'out' | string;
	deskripsi?: string;
	waktu: string;
	metode_bayar?: string;
	nominal?: number;
	localStatus?: 'pending' | 'review';
	[key: string]: unknown;
}

export function createCatatState() {
	let mode = $state<'pemasukan' | 'pengeluaran'>('pemasukan');
	let paymentMethod = $state<'tunai' | 'non-tunai'>('tunai');
	let date = $state('');
	let time = $state('');
	let rawNominal = $state('');
	let nominal = $state('');
	let jenis = $state('');
	let namaJenis = $state('');
	let nama = $state('');
	let error = $state('');
	let showDropdown = $state(false);
	let showNotifModal = $state(false);
	let notifModalMsg = $state('');
	let notifModalType = $state<NotifModalType>('warning');
	const currentUserRole = $derived(userRole.value || '');
	let recentTransactions = $state<CatatRecentTransaction[]>([]);
	let isLoadingRecent = $state(false);
	let recentError = $state('');
	let serviceDown = $state(false);
	let isSubmitting = $state(false);
	// Intent gagal terakhir: submit ulang isi SAMA sesudah gagal memakai ID sama
	// (dedup id server cegah ganda saat status ambigu). Sukses membersihkan;
	// isi sama yang disengaja sesudah sukses = transaksi baru dengan ID baru.
	let lastFailed: { fp: string; id: string } | null = null;

	const jenisPemasukan = [
		{ value: 'pendapatan_usaha', label: 'Pendapatan Usaha' },
		{ value: 'lainnya', label: 'Lainnya' }
	];
	const jenisPengeluaran = [
		{ value: 'beban_usaha', label: 'Beban Usaha' },
		{ value: 'lainnya', label: 'Lainnya' }
	];

	$effect(() => {
		if (mode === 'pemasukan') {
			if (!jenis || (jenis !== 'pendapatan_usaha' && jenis !== 'lainnya')) {
				jenis = 'pendapatan_usaha';
			}
		} else if (mode === 'pengeluaran') {
			if (!jenis || (jenis !== 'beban_usaha' && jenis !== 'lainnya')) {
				jenis = 'beban_usaha';
			}
		}
	});

	// Default SELALU dari instant sekarang dalam WITA,
	// bukan zona perangkat. witaToUtcISO di saveTransaksi sudah kanonik.
	function getLocalDateString() {
		return getTodayWita();
	}

	function getLocalTimeString() {
		return getNowWita().slice(11, 16);
	}

	async function loadRecentTransactions(localOnly = false) {
		const today = getTodayWita();
		const { startUtc, endUtc } = witaToUtcRange(today);
		const scope = readRecordsScope();
		const current = () => sameCatatScope(scope, readRecordsScope());
		const cached = () =>
			(readOfflineRecords<CatatRecentTransaction>('catat')?.rows ?? []).filter(
				(row) => row.waktu >= startUtc && row.waktu <= endUtc
			);
		let rows: CatatRecentTransaction[] = [];
		try {
			isLoadingRecent = true;
			recentError = '';
			if (navigator.onLine && !localOnly) {
				const capture = captureOfflineRecords<CatatRecentTransaction>('catat', scope);
				rows = await dbGet<CatatRecentTransaction>(
					'buku_kas',
					{
						sumber: 'catat',
						start: startUtc,
						end: endUtc,
						direction: 'desc',
						limit: '5'
					},
					scope?.branch,
					capture.observe
				);
				capture.store(rows);
				serviceDown = false;
			} else {
				rows = cached();
			}
		} catch (err) {
			recentError = 'Gagal memuat aktivitas terbaru. Coba muat ulang.';
			if (
				err instanceof TypeError ||
				(err instanceof DataApiError && (err.status === 429 || err.status >= 500))
			) {
				serviceDown = true;
				rows = cached();
			} else {
				serviceDown = false;
			}
		}
		try {
			const pending: CatatRecentTransaction[] = scope
				? (await getPendingTransactions()).flatMap((row) => {
						if (
							row.branch !== scope.branch ||
							row.queued_catat_user_id !== scope.userId ||
							row.sumber !== 'catat' ||
							typeof row.waktu !== 'string' ||
							row.waktu < startUtc ||
							row.waktu > endUtc ||
							typeof row.id !== 'string' ||
							rows.some((entry) => entry.id === row.id)
						)
							return [];
						return [
							{
								id: row.id,
								waktu: row.waktu,
								tipe: row.tipe === 'out' ? 'out' : 'in',
								deskripsi: typeof row.deskripsi === 'string' ? row.deskripsi : undefined,
								metode_bayar: typeof row.metode_bayar === 'string' ? row.metode_bayar : undefined,
								nominal: typeof row.nominal === 'number' ? row.nominal : undefined,
								localStatus: pendingNeedsAttention(row) ? 'review' : 'pending'
							}
						];
					})
				: [];
			if (current())
				recentTransactions = [...pending, ...rows].sort((a, b) => b.waktu.localeCompare(a.waktu));
		} catch {
			if (current()) recentTransactions = rows;
		} finally {
			isLoadingRecent = false;
		}
	}

	async function init() {
		if (!currentUserRole) {
			await hydrateSessionRole();
		}
		date = getLocalDateString();
		time = getLocalTimeString();
		jenis = mode === 'pemasukan' ? 'pendapatan_usaha' : 'beban_usaha';
		await Promise.all([
			resolveCatatShift(readRecordsScope(), isKasirRole(currentUserRole)),
			loadRecentTransactions()
		]);
	}

	function closeNotifModal() {
		showNotifModal = false;
	}

	async function saveTransaksi(form: {
		nominal: number;
		deskripsi: string;
		transaction_date: string;
		transaction_time: string;
		metode_bayar: string;
		jenis: string;
	}): Promise<
		| { status: 'saved'; id: string; pendingSync: boolean }
		| { status: 'queued'; id: string }
		| { status: 'blocked'; reason: string }
		| { status: 'failed'; reason: string }
	> {
		const scope = readRecordsScope();
		const shift = await resolveCatatShift(scope, isKasirRole(currentUserRole));
		if (!shift || !sameCatatScope(scope, readRecordsScope())) {
			notifModalMsg = 'Status shift belum terkonfirmasi. Sambungkan internet dan buka ulang Catat.';
			notifModalType = 'error';
			showNotifModal = true;
			return { status: 'blocked', reason: 'shift_belum_pasti' };
		}
		const { id: id_sesi_toko } = shift;
		const useLocal = serviceDown || shift.localOnly;
		if (!id_sesi_toko && isKasirRole(currentUserRole)) {
			notifModalMsg = 'Kasir tidak boleh melakukan transaksi saat toko tutup!';
			notifModalType = 'error';
			showNotifModal = true;
			return { status: 'blocked', reason: 'toko_tutup' };
		}
		if (!id_sesi_toko && !isKasirRole(currentUserRole)) {
			notifModalMsg =
				'PERINGATAN: Tidak ada sesi toko aktif! Transaksi akan dianggap di luar sesi dan tidak masuk ringkasan tutup toko.';
			notifModalType = 'warning';
			showNotifModal = true;
		}
		const utcTime = witaToUtcISO(form.transaction_date, form.transaction_time || '00:00');
		const intentFp = JSON.stringify({
			branch: scope?.branch,
			userId: scope?.userId,
			mode,
			nominal: form.nominal,
			deskripsi: form.deskripsi,
			date: form.transaction_date,
			time: form.transaction_time,
			metode: form.metode_bayar,
			jenis: form.jenis,
			sesi: id_sesi_toko
		});
		// ID stabil untuk retry sesudah gagal; sukses/isi beda selalu ID baru.
		const intentId = lastFailed && lastFailed.fp === intentFp ? lastFailed.id : crypto.randomUUID();
		const trx = {
			id: intentId,
			tipe: mode === 'pemasukan' ? 'in' : 'out',
			sumber: 'catat',
			metode_bayar: form.metode_bayar,
			nominal: form.nominal,
			deskripsi: form.deskripsi,
			id_sesi_toko,
			waktu: utcTime,
			jenis: form.jenis
		};
		const queue = async () => {
			const active = readRecordsScope();
			if (
				!scope ||
				!sameCatatScope(active, scope) ||
				!id_sesi_toko ||
				!readOfflineRecords('catat')
			) {
				notifModalMsg =
					'Sambungkan internet dan buka Catat saat shift aktif sebelum mencatat offline.';
				notifModalType = 'error';
				showNotifModal = true;
				lastFailed = { fp: intentFp, id: intentId };
				return { status: 'blocked', reason: 'belum_siap' } as const;
			}
			try {
				await addPendingTransaction({ ...trx, queued_catat_user_id: scope.userId }, scope.branch);
			} catch {
				notifModalMsg = 'Penyimpanan HP gagal. Catatan belum tersimpan; coba lagi.';
				notifModalType = 'error';
				showNotifModal = true;
				lastFailed = { fp: intentFp, id: intentId };
				return { status: 'failed', reason: 'queue_gagal' } as const;
			}
			notifModalMsg = 'Tersimpan di HP. Belum masuk laporan.';
			notifModalType = 'success';
			showNotifModal = true;
			lastFailed = null;
			return { status: 'queued', id: trx.id } as const;
		};
		if (!useLocal) {
			let pendingSync: boolean;
			try {
				const result = await dbPost(
					'buku_kas',
					'insert',
					{ ...trx, expected_catat_user_id: scope?.userId },
					undefined,
					scope?.branch
				);
				if (!result.ok) throw new Error('Catatan belum dikonfirmasi.');
				pendingSync = result.pending_sync === true;
			} catch (err) {
				if (
					err instanceof TypeError ||
					(!(err instanceof DataApiError) && !navigator.onLine) ||
					(err instanceof DataApiError && (err.status === 429 || err.status >= 500))
				)
					return queue();
				notifModalMsg =
					'Gagal menyimpan transaksi ke database: ' +
					(err instanceof Error ? err.message : 'Unknown error');
				notifModalType = 'error';
				showNotifModal = true;
				lastFailed = { fp: intentFp, id: intentId };
				return { status: 'failed', reason: 'server' };
			}
			// Refresh terpisah dari hasil mutasi: gagal refresh tidak membatalkan sukses.
			try {
				await cacheOrchestrator.invalidateCacheOnChange('buku_kas');
				await cacheOrchestrator.invalidateCacheOnChange('transaksi_kasir');
			} catch {
				// Cache invalidation is best-effort after the transaction has committed.
			}
			lastFailed = null;
			return { status: 'saved', id: trx.id, pendingSync };
		}
		return queue();
	}

	function handleNominalInput(e: Event) {
		const target = e.target as HTMLInputElement;
		const val = target.value.replace(/\D/g, '');
		rawNominal = val;
		nominal = formatRupiah(val);
	}

	function setTemplateNominal(val: number) {
		const current = parseInt(rawNominal || '0', 10);
		const next = current + val;
		rawNominal = next.toString();
		nominal = formatRupiah(next);
	}

	async function handleSubmit(e: Event) {
		e.preventDefault();
		error = '';
		if (isSubmitting) return;
		if (!securityUtils.checkFormRateLimit('catat_form')) {
			error = 'Terlalu banyak submission. Silakan tunggu sebentar.';
			return;
		}
		const trimmedDate = trimInput(date);
		const trimmedTime = trimInput(time);
		const trimmedNominal = trimInput(nominal);
		let trimmedJenis = trimInput(jenis);
		if (!trimmedJenis) {
			trimmedJenis = mode === 'pemasukan' ? 'pendapatan_usaha' : 'beban_usaha';
		}
		const trimmedNamaJenis = trimInput(namaJenis);
		const trimmedNama = trimInput(nama);
		const trimmedPaymentMethod = trimInput(paymentMethod);
		const timeValidation = validateTime(trimmedTime);
		const nominalValidation = validateNumber(trimmedNominal, { required: true, min: 0 });
		const jenisValidation = validateText(trimmedJenis, { required: true });
		const namaValidation = validateText(trimmedNama, {
			required: true,
			minLength: 2,
			maxLength: 100
		});
		const paymentMethodValidation = validateText(trimmedPaymentMethod, { required: true });
		const errors = [];
		if (!timeValidation.isValid) errors.push(`Waktu: ${timeValidation.errors.join(', ')}`);
		if (!nominalValidation.isValid) errors.push(`Nominal: ${nominalValidation.errors.join(', ')}`);
		if (!jenisValidation.isValid) errors.push(`Jenis: ${jenisValidation.errors.join(', ')}`);
		if (!namaValidation.isValid) errors.push(`Nama: ${namaValidation.errors.join(', ')}`);
		if (!paymentMethodValidation.isValid)
			errors.push(`Metode Pembayaran: ${paymentMethodValidation.errors.join(', ')}`);
		if (trimmedJenis === 'lainnya') {
			const namaJenisValidation = validateText(trimmedNamaJenis, {
				required: true,
				minLength: 2,
				maxLength: 50
			});
			if (!namaJenisValidation.isValid) {
				errors.push(`Nama Jenis: ${namaJenisValidation.errors.join(', ')}`);
			}
		}
		if (errors.length > 0) {
			error = errors.join('\n');
			return;
		}
		const dataToValidate = {
			nominal: parseFloat(trimmedNominal.replace(/\D/g, '')),
			deskripsi: trimmedNama,
			transaction_date: trimmedDate,
			transaction_time: trimmedTime,
			metode_bayar: trimmedPaymentMethod,
			jenis: trimmedJenis
		};
		const completeValidation = validateIncomeExpense(dataToValidate);
		if (!completeValidation.isValid) {
			error = completeValidation.errors.join('\n');
			return;
		}
		isSubmitting = true;
		try {
			const result = await saveTransaksi(dataToValidate);
			if (result.status === 'saved' || result.status === 'queued') {
				try {
					await loadRecentTransactions();
				} catch {
					// The save succeeded; recent-transaction refresh can be retried independently.
				}
				showToast(
					result.status === 'queued'
						? 'Transaksi antre, menunggu sinkronisasi.'
						: result.pendingSync
							? 'Catatan diterima kios. Menunggu sinkronisasi ke laporan.'
							: 'Transaksi berhasil dicatat!',
					'success',
					1800
				);
				rawNominal = '';
				nominal = '';
				namaJenis = '';
				nama = '';
			}
			// blocked/failed: input utuh, pesan sudah tampil via modal/error.
		} finally {
			isSubmitting = false;
		}
	}

	function getJenisLabel(val: string): string {
		if (mode === 'pemasukan') {
			if (val === 'pendapatan_usaha') return 'Pendapatan Usaha';
			if (val === 'lainnya') return 'Lainnya';
		} else {
			if (val === 'beban_usaha') return 'Beban Usaha';
			if (val === 'lainnya') return 'Lainnya';
		}
		return '';
	}

	function handleSetPemasukan() {
		if (mode !== 'pemasukan') {
			mode = 'pemasukan';
			if (jenis !== 'pendapatan_usaha' && jenis !== 'lainnya') {
				jenis = 'pendapatan_usaha';
			}
			if (jenis === 'lainnya') namaJenis = '';
			nama = '';
		}
	}
	function handleSetPengeluaran() {
		if (mode !== 'pengeluaran') {
			mode = 'pengeluaran';
			if (jenis !== 'beban_usaha' && jenis !== 'lainnya') {
				jenis = 'beban_usaha';
			}
			if (jenis === 'lainnya') namaJenis = '';
			nama = '';
		}
	}
	function handleSetTemplateNominal(val: number) {
		return () => setTemplateNominal(val);
	}

	return {
		get serviceDown() {
			return serviceDown;
		},
		get mode() {
			return mode;
		},
		get paymentMethod() {
			return paymentMethod;
		},
		set paymentMethod(v) {
			paymentMethod = v;
		},
		get date() {
			return date;
		},
		set date(v) {
			date = v;
		},
		get time() {
			return time;
		},
		set time(v) {
			time = v;
		},
		get rawNominal() {
			return rawNominal;
		},
		get nominal() {
			return nominal;
		},
		get jenis() {
			return jenis;
		},
		set jenis(v) {
			jenis = v;
		},
		get namaJenis() {
			return namaJenis;
		},
		set namaJenis(v) {
			namaJenis = v;
		},
		get nama() {
			return nama;
		},
		set nama(v) {
			nama = v;
		},
		get error() {
			return error;
		},
		get showDropdown() {
			return showDropdown;
		},
		set showDropdown(v) {
			showDropdown = v;
		},
		get showNotifModal() {
			return showNotifModal;
		},
		get notifModalMsg() {
			return notifModalMsg;
		},
		get notifModalType() {
			return notifModalType;
		},
		get currentUserRole() {
			return currentUserRole;
		},
		get recentTransactions() {
			return recentTransactions;
		},
		get isLoadingRecent() {
			return isLoadingRecent;
		},
		get recentError() {
			return recentError;
		},
		get isSubmitting() {
			return isSubmitting;
		},
		loadRecentTransactions,
		jenisPemasukan,
		jenisPengeluaran,
		init,
		closeNotifModal,
		handleNominalInput,
		handleSubmit,
		getJenisLabel,
		handleSetPemasukan,
		handleSetPengeluaran,
		handleSetTemplateNominal
	};
}
