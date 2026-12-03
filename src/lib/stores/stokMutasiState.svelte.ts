import { transactionService } from '$lib/services/transactionService';
import { showToast } from '$lib/stores/toastState.svelte';
import { fetchWithCsrfRetry } from '$lib/utils/csrf';
import { cacheOrchestrator } from '$lib/utils/cacheOrchestrator';
import { parseRupiah, parseQuantityInput } from '$lib/utils/currency';
import {
	convertToBaseUnit,
	safeConvertFromBaseUnit,
	getCompatibleUnits,
	formatQuantity,
	type UnitOption
} from '$lib/utils/unitConversion';
import type { Ingredient } from '$lib/types/product';
import { readMutationFrequency, recordMutationClick } from '$lib/utils/mutationFrequency';
import { selectedBranch } from '$lib/stores/selectedBranch.svelte';

export interface GroupedMutationPreset {
	key: string;
	delta_jumlah: number;
	catatan: string;
	occurrences: number;
	latest_created_at: string;
}

export function createStokMutasiState(deps: {
	reloadBahan: (forceRefresh?: boolean) => Promise<void>;
}) {
	let showMutasiModal = $state(false);
	let showMutasiCloseConfirm = $state(false);
	let selectedBahanForMutasi = $state<Ingredient | null>(null);
	let mutasiType = $state<'tambah' | 'kurang'>('tambah');
	let mutasiAmount = $state('');
	let mutasiUnit = $state('gram');
	let mutasiNotes = $state('');
	let isSavingMutasi = $state(false);
	let recentMutations = $state<Record<string, unknown>[]>([]);
	let isLoadingMutasiHistory = $state(false);
	let showHistorySection = $state(false);

	let recordKasTransaction = $state(false);
	let kasNominal = $state('');
	let kasPaymentMethod = $state<'tunai' | 'non-tunai'>('tunai');
	let kasCategory = $state<'beban_usaha' | 'lainnya'>('beban_usaha');
	let updateHppWithPurchase = $state(true);
	let mutasiOperationKey = $state('');
	let mutasiGeneration = 0;
	let mutasiPendingRequest = $state<{
		body: string;
		branch: string;
		signedDelta: number;
		bahanNama: string;
		satuan: string;
		withKas: boolean;
		ambiguousResult: boolean;
	} | null>(null);

	const filteredMutations = $derived.by<GroupedMutationPreset[]>(() => {
		if (!selectedBahanForMutasi || !recentMutations.length) return [];
		const freqMap = readMutationFrequency();
		const bahanId = String(selectedBahanForMutasi.id);
		const groupMap = new Map<string, GroupedMutationPreset>();

		for (const m of recentMutations) {
			const delta = Number(m.delta_jumlah) || 0;
			const source = String(m.source || m.sumber || '').toLowerCase();
			const note = String(m.catatan || '').trim();

			if (source === 'pos' || note.toLowerCase().startsWith('checkout')) continue;
			if (mutasiType === 'tambah' && delta <= 0) continue;
			if (mutasiType === 'kurang' && delta >= 0) continue;

			const absDelta = Math.abs(delta);
			const cleanNote = note || (delta > 0 ? 'Stok Masuk' : 'Stok Keluar');
			const groupKey = `${bahanId}_${absDelta}_${cleanNote.toLowerCase()}`;
			const time = m.created_at ? String(m.created_at) : '';

			if (!groupMap.has(groupKey)) {
				const clickBoost = freqMap[groupKey] || 0;
				groupMap.set(groupKey, {
					key: groupKey,
					delta_jumlah: delta,
					catatan: cleanNote,
					occurrences: 1 + clickBoost,
					latest_created_at: time
				});
			} else {
				const existing = groupMap.get(groupKey)!;
				existing.occurrences += 1;
				if (
					time &&
					(!existing.latest_created_at ||
						new Date(time).getTime() > new Date(existing.latest_created_at).getTime())
				) {
					existing.latest_created_at = time;
				}
			}
		}

		return Array.from(groupMap.values())
			.sort((a, b) => {
				if (b.occurrences !== a.occurrences) return b.occurrences - a.occurrences;
				const timeA = a.latest_created_at ? new Date(a.latest_created_at).getTime() : 0;
				const timeB = b.latest_created_at ? new Date(b.latest_created_at).getTime() : 0;
				return timeB - timeA;
			})
			.slice(0, 10);
	});

	const mutasiCompatibleUnits = $derived.by<UnitOption[]>(() => {
		if (!selectedBahanForMutasi) return [];
		return getCompatibleUnits(selectedBahanForMutasi.satuan || 'gram');
	});

	const terakhirKulakanPreset = $derived.by(() => {
		if (!selectedBahanForMutasi) return null;
		const storedBase = Number(selectedBahanForMutasi.jumlah_beli_terakhir || 0);
		if (!Number.isFinite(storedBase) || storedBase <= 0) return null;
		const baseUnit = selectedBahanForMutasi.satuan || 'gram';
		const buyUnit = selectedBahanForMutasi.satuan_beli || baseUnit;
		const pack = Number(selectedBahanForMutasi.isi_per_kemasan) || 1;
		const display = safeConvertFromBaseUnit(storedBase, buyUnit, baseUnit, pack);
		if (Number.isFinite(display) && display > 0) return { amount: display, unit: buyUnit };
		return { amount: storedBase, unit: baseUnit };
	});

	const mutasiBaseAmount = $derived.by(() => {
		if (!selectedBahanForMutasi || !mutasiAmount) return 0;
		const parsed = parseQuantityInput(mutasiAmount);
		if (!parsed || isNaN(parsed) || parsed <= 0) return 0;
		try {
			const base = convertToBaseUnit(
				parsed,
				mutasiUnit,
				selectedBahanForMutasi.satuan || 'gram',
				Number(selectedBahanForMutasi.isi_per_kemasan) || 1
			);
			return Number.isFinite(base) ? base : 0;
		} catch {
			return 0;
		}
	});

	const mutasiPreviewFinalStock = $derived.by(() => {
		if (!selectedBahanForMutasi) return 0;
		const current = Number(selectedBahanForMutasi.stok_saat_ini || 0);
		const delta = mutasiType === 'tambah' ? mutasiBaseAmount : -mutasiBaseAmount;
		return Math.max(0, current + delta);
	});

	let mutasiHistoryGen = 0;

	async function loadMutasiHistory(bahanId: string | number) {
		const requestGen = ++mutasiHistoryGen;
		isLoadingMutasiHistory = true;
		try {
			const rows = await transactionService.getRows('bahan_mutasi', {
				bahan_id: String(bahanId),
				limit: '50'
			});
			if (requestGen !== mutasiHistoryGen) return;
			recentMutations = rows || [];
		} catch {
			if (requestGen !== mutasiHistoryGen) return;
			recentMutations = [];
		} finally {
			if (requestGen === mutasiHistoryGen) {
				isLoadingMutasiHistory = false;
			}
		}
	}

	function openMutasi(bahan: Ingredient, type: 'tambah' | 'kurang' = 'tambah') {
		mutasiGeneration += 1;
		mutasiPendingRequest = null;
		showMutasiCloseConfirm = false;
		isSavingMutasi = false;
		selectedBahanForMutasi = bahan;
		mutasiType = type;
		mutasiAmount = '';
		mutasiUnit =
			type === 'tambah' && bahan.satuan_beli ? bahan.satuan_beli : bahan.satuan || 'gram';
		mutasiNotes = '';
		recordKasTransaction = false;
		kasNominal = '';
		kasPaymentMethod = 'tunai';
		kasCategory = 'beban_usaha';
		updateHppWithPurchase = true;
		mutasiOperationKey = crypto.randomUUID();
		showHistorySection = false;
		showMutasiModal = true;
		void loadMutasiHistory(bahan.id);
	}

	function resetAndCloseMutasiModal() {
		mutasiGeneration += 1;
		mutasiPendingRequest = null;
		showMutasiCloseConfirm = false;
		mutasiOperationKey = '';
		isSavingMutasi = false;
		showMutasiModal = false;
		selectedBahanForMutasi = null;
		recentMutations = [];
		recordKasTransaction = false;
		kasNominal = '';
	}

	function closeMutasiModal() {
		if (mutasiPendingRequest) {
			showMutasiCloseConfirm = true;
			return;
		}
		resetAndCloseMutasiModal();
	}

	function confirmCloseMutasiModal() {
		resetAndCloseMutasiModal();
	}

	function cancelCloseMutasiModal() {
		showMutasiCloseConfirm = false;
	}

	function setQuickAmount(amount: number, unit?: string, note?: string) {
		mutasiAmount = String(amount);
		if (unit) mutasiUnit = unit;
		if (note) mutasiNotes = note;
	}

	function setQuickNote(note: string) {
		mutasiNotes = note;
	}

	function applyMutationFromHistory(preset: GroupedMutationPreset) {
		if (!selectedBahanForMutasi) return;
		const delta = preset.delta_jumlah;
		if (delta === 0) return;

		const absDelta = Math.abs(delta);
		const note = preset.catatan || '';

		recordMutationClick(preset.key);

		mutasiType = delta > 0 ? 'tambah' : 'kurang';
		mutasiAmount = String(absDelta);
		mutasiUnit = selectedBahanForMutasi.satuan || 'gram';
		mutasiNotes = note;
		showToast(
			`Pilihan "${note}" diterapkan (${delta > 0 ? '+' : ''}${formatQuantity(delta)} ${selectedBahanForMutasi.satuan})`,
			'info'
		);
	}

	async function handleSaveMutasi(e: SubmitEvent) {
		e.preventDefault();
		if (!selectedBahanForMutasi || isSavingMutasi) return;

		const baseQty = mutasiBaseAmount;
		if (!mutasiPendingRequest && baseQty <= 0) {
			showToast('Jumlah harus lebih dari 0', 'error');
			return;
		}

		const generation = mutasiGeneration;
		isSavingMutasi = true;
		try {
			if (!mutasiPendingRequest) {
				const parsedAmount = parseQuantityInput(mutasiAmount);
				const parsedNominal = parseRupiah(kasNominal);
				const withKas = recordKasTransaction && parsedNominal > 0;
				const deskripsiKas =
					mutasiNotes.trim() ||
					(mutasiType === 'tambah'
						? `Kulakan Bahan: ${selectedBahanForMutasi.nama} (${mutasiAmount} ${mutasiUnit})`
						: `Beban Kerusakan Bahan: ${selectedBahanForMutasi.nama} (${mutasiAmount} ${mutasiUnit})`);
				const branch = selectedBranch.value;
				mutasiPendingRequest = {
					branch,
					body: JSON.stringify({
						branch,
						payload: {
							bahan_id: String(selectedBahanForMutasi.id),
							arah: mutasiType,
							jumlah: parsedAmount,
							satuan: mutasiUnit,
							catatan: mutasiNotes.trim() || undefined,
							operation_key: mutasiOperationKey,
							kas: withKas
								? {
										nominal: parsedNominal,
										metode_bayar: kasPaymentMethod,
										jenis: kasCategory,
										deskripsi: deskripsiKas
									}
								: null,
							update_hpp: mutasiType === 'tambah' && updateHppWithPurchase
						}
					}),
					signedDelta: mutasiType === 'tambah' ? baseQty : -baseQty,
					bahanNama: selectedBahanForMutasi.nama,
					satuan: selectedBahanForMutasi.satuan || 'gram',
					withKas,
					ambiguousResult: false
				};
			}
			const intent = mutasiPendingRequest;
			const res = await fetchWithCsrfRetry('/api/bahan/purchase', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: intent.body
			});
			if (generation !== mutasiGeneration || selectedBranch.value !== intent.branch) return;
			if (!res.ok) {
				const detail = await res.json().catch(() => null);
				if (generation !== mutasiGeneration) return;
				if (res.status === 400 && !intent.ambiguousResult) mutasiPendingRequest = null;
				else intent.ambiguousResult = true;
				showToast(
					`Gagal mengubah stok: ${detail?.message || `HTTP ${res.status}`}. Periksa riwayat sebelum membuat kulakan baru.`,
					'error'
				);
				return;
			}

			const receipt = (await res.json()) as { pending_sync?: boolean };
			await cacheOrchestrator.clearAllCaches();
			await cacheOrchestrator.invalidateCacheOnChange('bahan');
			await cacheOrchestrator.invalidateCacheOnChange('buku_kas');

			if (generation !== mutasiGeneration || selectedBranch.value !== intent.branch) return;
			const notifExtra = receipt.pending_sync
				? '. Riwayat dan laporan menunggu sinkronisasi.'
				: intent.withKas
					? ' & Pengeluaran kas tercatat'
					: '';
			mutasiPendingRequest = null;
			showToast(
				`Stok ${intent.bahanNama} berhasil diubah (${intent.signedDelta > 0 ? '+' : ''}${formatQuantity(intent.signedDelta)} ${intent.satuan})${notifExtra}`
			);
			closeMutasiModal();
			await deps.reloadBahan(true);
		} catch {
			if (generation === mutasiGeneration) {
				if (mutasiPendingRequest) mutasiPendingRequest.ambiguousResult = true;
				showToast(
					'Hasil kulakan belum terkonfirmasi. Coba lagi dengan permintaan yang sama.',
					'error'
				);
			}
		} finally {
			if (generation === mutasiGeneration) isSavingMutasi = false;
		}
	}

	function invalidateGeneration(): void {
		mutasiGeneration++;
	}

	return {
		get showMutasiModal() {
			return showMutasiModal;
		},
		get showMutasiCloseConfirm() {
			return showMutasiCloseConfirm;
		},
		get selectedBahanForMutasi() {
			return selectedBahanForMutasi;
		},
		get mutasiType() {
			return mutasiType;
		},
		get mutasiAmount() {
			return mutasiAmount;
		},
		set mutasiAmount(value) {
			mutasiAmount = value;
		},
		get mutasiUnit() {
			return mutasiUnit;
		},
		set mutasiUnit(value) {
			mutasiUnit = value;
		},
		get mutasiNotes() {
			return mutasiNotes;
		},
		set mutasiNotes(value) {
			mutasiNotes = value;
		},
		get isSavingMutasi() {
			return isSavingMutasi;
		},
		get isLoadingMutasiHistory() {
			return isLoadingMutasiHistory;
		},
		get showHistorySection() {
			return showHistorySection;
		},
		set showHistorySection(value) {
			showHistorySection = value;
		},
		get recordKasTransaction() {
			return recordKasTransaction;
		},
		set recordKasTransaction(value) {
			recordKasTransaction = value;
		},
		get kasNominal() {
			return kasNominal;
		},
		set kasNominal(value) {
			kasNominal = value;
		},
		get kasPaymentMethod() {
			return kasPaymentMethod;
		},
		set kasPaymentMethod(value) {
			kasPaymentMethod = value;
		},
		get kasCategory() {
			return kasCategory;
		},
		set kasCategory(value) {
			kasCategory = value;
		},
		get updateHppWithPurchase() {
			return updateHppWithPurchase;
		},
		set updateHppWithPurchase(value) {
			updateHppWithPurchase = value;
		},
		get mutasiPendingRequest() {
			return mutasiPendingRequest;
		},
		get filteredMutations() {
			return filteredMutations;
		},
		get mutasiCompatibleUnits() {
			return mutasiCompatibleUnits;
		},
		get terakhirKulakanPreset() {
			return terakhirKulakanPreset;
		},
		get mutasiBaseAmount() {
			return mutasiBaseAmount;
		},
		get mutasiPreviewFinalStock() {
			return mutasiPreviewFinalStock;
		},
		openMutasi,
		closeMutasiModal,
		confirmCloseMutasiModal,
		cancelCloseMutasiModal,
		setQuickAmount,
		setQuickNote,
		applyMutationFromHistory,
		handleSaveMutasi,
		invalidateGeneration
	};
}
