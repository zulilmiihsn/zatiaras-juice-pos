import { productService } from '$lib/services/productService';
import { transactionService } from '$lib/services/transactionService';
import { showToast } from '$lib/stores/toastState.svelte';
import {
	formatRupiah,
	parseRupiah,
	sanitizeQuantityDraft,
	formatQuantityField
} from '$lib/utils/currency';
import {
	bahanFormFromIngredient,
	buildBahanPayload,
	emptyBahanForm,
	DEFAULT_BAHAN_CATEGORY,
	type BahanForm
} from '$lib/utils/bahanForm';
import { evaluateAndAlertLowStock } from '$lib/services/stockAlertService';
import type { Ingredient } from '$lib/types/product';
import {
	filterLowStock,
	filterBahan,
	buildCategoryOptions,
	countCategory
} from '$lib/utils/stockHealth';

const DEFAULT_CATEGORIES = [
	'Bahan Baku',
	'Buah & Jus',
	'Sirup & Gula',
	'Topping',
	'Kemasan',
	'Barang Jadi'
];

export function createStokBahanState() {
	let bahanList = $state<Ingredient[]>([]);
	let isLoading = $state(true);
	let searchKeyword = $state('');
	let selectedCategory = $state('all');

	const categoryOptions = $derived(buildCategoryOptions(bahanList, DEFAULT_CATEGORIES));
	const dynamicCategories = $derived(categoryOptions.dynamic);
	const availableCategoryOptions = $derived(categoryOptions.available);
	const lowStockItems = $derived(filterLowStock(bahanList));
	const filteredBahan = $derived.by(() => filterBahan(bahanList, searchKeyword, selectedCategory));

	function getCategoryCount(cat: string): number {
		return countCategory(bahanList, lowStockItems.length, cat);
	}

	let bahanLoadGeneration = 0;
	async function loadBahan(forceRefresh = true) {
		const generation = ++bahanLoadGeneration;
		const alive = () => generation === bahanLoadGeneration;
		isLoading = true;
		try {
			const data = (await productService.getIngredients(forceRefresh)) as unknown as Ingredient[];
			if (!alive()) return;
			bahanList = data || [];
			evaluateAndAlertLowStock(bahanList);
		} catch {
			if (!alive()) return;
			showToast('Gagal memuat data stok bahan', 'error');
		} finally {
			if (alive()) isLoading = false;
		}
	}

	let showBahanModal = $state(false);
	let editBahanId = $state<string | number | null>(null);
	let bahanForm = $state<BahanForm>(emptyBahanForm());
	const editingBahan = $derived(
		editBahanId === null
			? null
			: (bahanList.find((b) => String(b.id) === String(editBahanId)) ?? null)
	);

	function openAddModal() {
		editBahanId = null;
		bahanForm = emptyBahanForm(
			selectedCategory !== 'all' && selectedCategory !== 'low_stock'
				? selectedCategory
				: DEFAULT_BAHAN_CATEGORY
		);
		showBahanModal = true;
	}

	function openEditModal(bahan: Ingredient) {
		editBahanId = bahan.id;
		bahanForm = bahanFormFromIngredient(bahan, availableCategoryOptions);
		showBahanModal = true;
	}

	function closeBahanModal() {
		showBahanModal = false;
		editBahanId = null;
	}

	async function handleSaveBahan(e: SubmitEvent) {
		e.preventDefault();
		const built = buildBahanPayload(bahanForm, Boolean(editBahanId), editingBahan);
		if (!built.ok) {
			showToast(built.error, 'error');
			return;
		}
		const payload = built.payload;

		try {
			if (editBahanId) {
				await transactionService.updateRows('bahan', payload, { id: String(editBahanId) });
				showToast('Bahan berhasil diperbarui');
			} else {
				await transactionService.insertRows('bahan', payload);
				showToast('Bahan baru berhasil ditambahkan');
			}
			closeBahanModal();
			await loadBahan();
		} catch {
			showToast('Gagal menyimpan bahan', 'error');
		}
	}

	let showDeleteModal = $state(false);
	let deleteTargetId = $state<string | number | null>(null);

	function openDeleteConfirm(id: string | number) {
		deleteTargetId = id;
		showDeleteModal = true;
	}

	function closeDeleteConfirm() {
		showDeleteModal = false;
		deleteTargetId = null;
	}

	async function handleDeleteBahan() {
		if (!deleteTargetId) return;
		try {
			await transactionService.deleteRows('bahan', { id: String(deleteTargetId) });
			showToast('Bahan berhasil dihapus');
			showDeleteModal = false;
			deleteTargetId = null;
			await loadBahan();
		} catch {
			showToast('Gagal menghapus bahan', 'error');
		}
	}

	function handleRupiahFormat(
		e: Event,
		field:
			| 'stok_saat_ini'
			| 'ambang_stok'
			| 'jumlah_beli_terakhir'
			| 'biaya_beli_terakhir'
			| 'isi_per_kemasan'
	) {
		const target = e.target as HTMLInputElement;
		if (field === 'biaya_beli_terakhir') {
			const parsed = parseRupiah(target.value);
			bahanForm[field] = parsed ? formatRupiah(parsed) : '';
			return;
		}
		bahanForm[field] = sanitizeQuantityDraft(target.value);
	}

	function handleQuantityBlur(
		field: 'stok_saat_ini' | 'ambang_stok' | 'jumlah_beli_terakhir' | 'isi_per_kemasan'
	) {
		formatQuantityField(bahanForm, field);
	}

	function invalidateGeneration(): void {
		bahanLoadGeneration++;
	}

	return {
		get bahanList() {
			return bahanList;
		},
		get isLoading() {
			return isLoading;
		},
		get searchKeyword() {
			return searchKeyword;
		},
		set searchKeyword(value) {
			searchKeyword = value;
		},
		get selectedCategory() {
			return selectedCategory;
		},
		set selectedCategory(value) {
			selectedCategory = value;
		},
		get showBahanModal() {
			return showBahanModal;
		},
		get editBahanId() {
			return editBahanId;
		},
		get bahanForm() {
			return bahanForm;
		},
		set bahanForm(value) {
			bahanForm = value;
		},
		get showDeleteModal() {
			return showDeleteModal;
		},
		get dynamicCategories() {
			return dynamicCategories;
		},
		get availableCategoryOptions() {
			return availableCategoryOptions;
		},
		get lowStockItems() {
			return lowStockItems;
		},
		get filteredBahan() {
			return filteredBahan;
		},
		get editingBahan() {
			return editingBahan;
		},
		getCategoryCount,
		loadBahan,
		openAddModal,
		openEditModal,
		closeBahanModal,
		handleSaveBahan,
		openDeleteConfirm,
		closeDeleteConfirm,
		handleDeleteBahan,
		handleRupiahFormat,
		handleQuantityBlur,
		invalidateGeneration
	};
}
