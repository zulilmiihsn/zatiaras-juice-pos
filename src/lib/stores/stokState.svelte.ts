// State, perintah, dan lifecycle halaman Stok; komponen dialog menerima `s`.
import { realtimeManager } from '$lib/realtime/realtimeManager';
import { refreshBus } from '$lib/utils/refreshBus';
import { createStokBahanState } from '$lib/stores/stokBahanState.svelte';
import { createStokMutasiState } from '$lib/stores/stokMutasiState.svelte';

export function createStokState() {
	const bahanSt = createStokBahanState();
	const mutasiSt = createStokMutasiState({
		reloadBahan: (forceRefresh = true) => bahanSt.loadBahan(forceRefresh)
	});

	let offStokBus: (() => void) | null = null;
	let stokRealtimeDisposers: Array<() => void> = [];
	let stokMounted = false;

	function handlePenjualanBerhasil(): void {
		void bahanSt.loadBahan(true);
	}

	function teardownStokSubscriptions(): void {
		stokMounted = false;
		bahanSt.invalidateGeneration();
		mutasiSt.invalidateGeneration();
		if (typeof window !== 'undefined') {
			window.removeEventListener('penjualan-berhasil', handlePenjualanBerhasil);
		}
		if (offStokBus) offStokBus();
		offStokBus = null;
		for (const unsub of stokRealtimeDisposers) unsub();
		stokRealtimeDisposers = [];
	}

	function mount(): void {
		stokMounted = true;
		offStokBus = refreshBus.on('stok', () => {
			if (stokMounted) void bahanSt.loadBahan(true);
		});
		window.addEventListener('penjualan-berhasil', handlePenjualanBerhasil);
		stokRealtimeDisposers.push(
			realtimeManager.subscribe('bahan', () => {
				if (stokMounted) void bahanSt.loadBahan(true);
			})
		);
		stokRealtimeDisposers.push(
			realtimeManager.subscribe('bahan_mutasi', () => {
				if (stokMounted) void bahanSt.loadBahan(true);
			})
		);
		stokRealtimeDisposers.push(
			realtimeManager.subscribe('transaksi_kasir', () => {
				if (stokMounted) void bahanSt.loadBahan(true);
			})
		);
		void bahanSt.loadBahan(true);
	}

	function destroy(): void {
		teardownStokSubscriptions();
	}

	return {
		get bahanList() {
			return bahanSt.bahanList;
		},
		get isLoading() {
			return bahanSt.isLoading;
		},
		get searchKeyword() {
			return bahanSt.searchKeyword;
		},
		set searchKeyword(value) {
			bahanSt.searchKeyword = value;
		},
		get selectedCategory() {
			return bahanSt.selectedCategory;
		},
		set selectedCategory(value) {
			bahanSt.selectedCategory = value;
		},
		get showBahanModal() {
			return bahanSt.showBahanModal;
		},
		get editBahanId() {
			return bahanSt.editBahanId;
		},
		get bahanForm() {
			return bahanSt.bahanForm;
		},
		set bahanForm(value) {
			bahanSt.bahanForm = value;
		},
		get showMutasiModal() {
			return mutasiSt.showMutasiModal;
		},
		get showMutasiCloseConfirm() {
			return mutasiSt.showMutasiCloseConfirm;
		},
		get selectedBahanForMutasi() {
			return mutasiSt.selectedBahanForMutasi;
		},
		get mutasiType() {
			return mutasiSt.mutasiType;
		},
		get mutasiAmount() {
			return mutasiSt.mutasiAmount;
		},
		set mutasiAmount(value) {
			mutasiSt.mutasiAmount = value;
		},
		get mutasiUnit() {
			return mutasiSt.mutasiUnit;
		},
		set mutasiUnit(value) {
			mutasiSt.mutasiUnit = value;
		},
		get mutasiNotes() {
			return mutasiSt.mutasiNotes;
		},
		set mutasiNotes(value) {
			mutasiSt.mutasiNotes = value;
		},
		get isSavingMutasi() {
			return mutasiSt.isSavingMutasi;
		},
		get isLoadingMutasiHistory() {
			return mutasiSt.isLoadingMutasiHistory;
		},
		get showHistorySection() {
			return mutasiSt.showHistorySection;
		},
		set showHistorySection(value) {
			mutasiSt.showHistorySection = value;
		},
		get recordKasTransaction() {
			return mutasiSt.recordKasTransaction;
		},
		set recordKasTransaction(value) {
			mutasiSt.recordKasTransaction = value;
		},
		get kasNominal() {
			return mutasiSt.kasNominal;
		},
		set kasNominal(value) {
			mutasiSt.kasNominal = value;
		},
		get kasPaymentMethod() {
			return mutasiSt.kasPaymentMethod;
		},
		set kasPaymentMethod(value) {
			mutasiSt.kasPaymentMethod = value;
		},
		get kasCategory() {
			return mutasiSt.kasCategory;
		},
		set kasCategory(value) {
			mutasiSt.kasCategory = value;
		},
		get updateHppWithPurchase() {
			return mutasiSt.updateHppWithPurchase;
		},
		set updateHppWithPurchase(value) {
			mutasiSt.updateHppWithPurchase = value;
		},
		get mutasiPendingRequest() {
			return mutasiSt.mutasiPendingRequest;
		},
		get showDeleteModal() {
			return bahanSt.showDeleteModal;
		},
		get dynamicCategories() {
			return bahanSt.dynamicCategories;
		},
		get availableCategoryOptions() {
			return bahanSt.availableCategoryOptions;
		},
		get lowStockItems() {
			return bahanSt.lowStockItems;
		},
		get filteredBahan() {
			return bahanSt.filteredBahan;
		},
		get filteredMutations() {
			return mutasiSt.filteredMutations;
		},
		get mutasiCompatibleUnits() {
			return mutasiSt.mutasiCompatibleUnits;
		},
		get terakhirKulakanPreset() {
			return mutasiSt.terakhirKulakanPreset;
		},
		get mutasiBaseAmount() {
			return mutasiSt.mutasiBaseAmount;
		},
		get mutasiPreviewFinalStock() {
			return mutasiSt.mutasiPreviewFinalStock;
		},
		getCategoryCount: bahanSt.getCategoryCount,
		openAddModal: bahanSt.openAddModal,
		openEditModal: bahanSt.openEditModal,
		closeBahanModal: bahanSt.closeBahanModal,
		handleSaveBahan: bahanSt.handleSaveBahan,
		openMutasi: mutasiSt.openMutasi,
		closeMutasiModal: mutasiSt.closeMutasiModal,
		confirmCloseMutasiModal: mutasiSt.confirmCloseMutasiModal,
		cancelCloseMutasiModal: mutasiSt.cancelCloseMutasiModal,
		setQuickAmount: mutasiSt.setQuickAmount,
		setQuickNote: mutasiSt.setQuickNote,
		applyMutationFromHistory: mutasiSt.applyMutationFromHistory,
		handleSaveMutasi: mutasiSt.handleSaveMutasi,
		openDeleteConfirm: bahanSt.openDeleteConfirm,
		closeDeleteConfirm: bahanSt.closeDeleteConfirm,
		handleDeleteBahan: bahanSt.handleDeleteBahan,
		handleRupiahFormat: bahanSt.handleRupiahFormat,
		handleQuantityBlur: bahanSt.handleQuantityBlur,
		get editingBahan() {
			return bahanSt.editingBahan;
		},
		mount,
		destroy
	};
}

export type StokState = ReturnType<typeof createStokState>;
