// State UI, perintah, dan lifecycle halaman POS. Katalog dan keranjang ada di store pos/cart.
import { browser } from '$app/environment';
import { goto } from '$app/navigation';
import { createPosState, type PosProduct } from '$lib/stores/posState.svelte';
import { createPosProductSheet } from '$lib/stores/posProductSheet.svelte';
import { posCart } from '$lib/stores/posCart.svelte';
import { userRole } from '$lib/stores/userRole.svelte';
import { showToast } from '$lib/stores/toastState.svelte';
import { productService } from '$lib/services/productService';
import { getSesiAktif } from '$lib/services/sesiTokoService';
import {
	evaluateAndAlertLowStock,
	isStrictStockEnforcement
} from '$lib/services/stockAlertService';
import { realtimeManager } from '$lib/realtime/realtimeManager';
import { stockPolicyState } from '$lib/stores/stockPolicyState.svelte';
import { debounce, fuzzySearch } from '$lib/utils/performance';
import { ICE_OPTIONS, SUGAR_OPTIONS } from '$lib/utils/orderDetails';
import { POS_SKELETON } from '$lib/constants/ui';
import type { Ingredient } from '$lib/types/product';
import type { TokoSession } from '$lib/types/store';
import type { CartItem } from '$lib/types/cart';

import { getKioskPos, kioskDisplayCatalog } from '$lib/services/kioskPosSession';
import { readPendingKioskPayment } from '$lib/services/kioskPosPayment';

export function createPosPageState() {
	const kiosk = getKioskPos();
	const pos = createPosState(kiosk ? () => kioskDisplayCatalog(kiosk.session.products) : undefined);
	const cart = kiosk?.cart ?? posCart;

	const currentUserRole = $derived(userRole.value || '');

	let sesiAktif: TokoSession | null = null;
	let lowStockIngredients = $state<Ingredient[]>([]);
	let strictStockMode = $state(false);

	/** Jumlah porsi produk ini di keranjang (semua varian), satu aturan untuk semua cek stok. */
	function qtyInCart(productId: string | number): number {
		return cart.items
			.filter((it) => String(it.product.id) === String(productId))
			.reduce((sum, it) => sum + it.jumlah, 0);
	}

	function syncStrictStockPreference(): void {
		strictStockMode = isStrictStockEnforcement() && !stockPolicyState.ignored;
	}

	async function cekSesiTokoAktif(): Promise<void> {
		sesiAktif = await getSesiAktif();
	}

	async function checkLowStock(): Promise<void> {
		if (stockPolicyState.ignored) {
			lowStockIngredients = [];
			return;
		}
		try {
			const ingredients = (await productService.getIngredients()) as unknown as Ingredient[];
			if (Array.isArray(ingredients)) {
				lowStockIngredients = evaluateAndAlertLowStock(ingredients);
			}
		} catch {
			// no-op
		}
	}

	let realtimeDisposers: Array<() => void> = [];
	let pendingKioskPayment = $state(false);

	function readPendingPayment() {
		if (!kiosk) return;
		try {
			pendingKioskPayment = readPendingKioskPayment(kiosk.session) !== null;
		} catch {
			// A blocked store must not be mistaken for an empty payment queue.
			pendingKioskPayment = true;
		}
	}

	function mount(): void {
		cart.reloadFromStorage();
		if (kiosk) {
			readPendingPayment();
			window.addEventListener('storage', readPendingPayment);
			return;
		}
		void stockPolicyState.refresh().finally(() => {
			syncStrictStockPreference();
			checkLowStock();
		});
		cekSesiTokoAktif();
		if (browser) {
			window.addEventListener('openTokoModal', cekSesiTokoAktif);
			window.addEventListener('storage', syncStrictStockPreference);
			realtimeDisposers.push(realtimeManager.subscribe('bahan', checkLowStock));
			realtimeDisposers.push(realtimeManager.subscribe('produk', syncStrictStockPreference));
			realtimeDisposers.push(
				realtimeManager.subscribe('stock_policy', () => {
					void stockPolicyState.refresh().finally(() => {
						syncStrictStockPreference();
						checkLowStock();
					});
				})
			);
		}
	}

	function destroy(): void {
		if (browser) {
			window.removeEventListener('openTokoModal', cekSesiTokoAktif);
			window.removeEventListener('storage', syncStrictStockPreference);
			window.removeEventListener('storage', readPendingPayment);
			for (const unsub of realtimeDisposers) unsub();
			realtimeDisposers = [];
		}
	}

	// Kategori & Produk
	let selectedCategory = $state('all');
	const categories = $derived(
		[...(pos.kategoriData || [])].sort((a, b) =>
			(a.nama || '').localeCompare(b.nama || '', 'id', { sensitivity: 'base' })
		)
	);
	const products = $derived(pos.produkData);
	const addOns = $derived(pos.tambahanData);
	$effect(() => {
		if (
			selectedCategory !== 'all' &&
			!categories.some((category) => String(category.id) === selectedCategory)
		) {
			selectedCategory = 'all';
		}
	});

	const categoryMap = $derived(new Map(categories.map((c) => [String(c.id), c.nama || ''])));

	// Jenis gula dan es
	const sugarOptions = SUGAR_OPTIONS;
	const iceOptions = ICE_OPTIONS;

	const sheet = createPosProductSheet({
		pos,
		cart,
		kiosk,
		products: () => products,
		addOns: () => addOns,
		strictStockMode: () => strictStockMode,
		sesiAktif: () => sesiAktif,
		currentUserRole: () => currentUserRole,
		qtyInCart,
		showToastNotif,
		showErrorNotif,
		closeCartSheet: () => (showCartModal = false)
	});

	let imageError = $state<Record<string, boolean>>({});

	// Search produk dengan debounce
	let search = $state('');
	const debouncedSearch = debounce((value: string) => {
		search = value;
	}, 300);

	function handleSearchInput(value: string) {
		debouncedSearch(value);
	}

	// Memoized computed values
	const totalItems = $derived(cart.totalItems);
	const totalHarga = $derived(cart.totalHarga);

	// Memoized filtered products
	const filteredProducts = $derived(
		(() => {
			let filtered = products;
			if (search) {
				filtered = fuzzySearch(search, products);
			}
			if (selectedCategory !== 'all') {
				filtered = filtered.filter((p) => String(p.kategori_id) === String(selectedCategory));
			}

			return [...filtered].sort((a, b) => {
				if (search) return 0; // pertahankan ranking pencarian fuzzy

				if (selectedCategory === 'all') {
					const catA = a.kategori_id
						? categoryMap.get(String(a.kategori_id)) || '\uffff'
						: '\uffff';
					const catB = b.kategori_id
						? categoryMap.get(String(b.kategori_id)) || '\uffff'
						: '\uffff';
					const catCompare = catA.localeCompare(catB, 'id', { sensitivity: 'base' });
					if (catCompare !== 0) return catCompare;
				}

				return (a.nama || '').localeCompare(b.nama || '', 'id', { sensitivity: 'base' });
			});
		})()
	);

	let showCartModal = $state(false);
	function openCartModal() {
		sheet.showModal = false;
		showCartModal = true;
	}
	function closeCartModal() {
		showCartModal = false;
	}
	function handleImgError(id: string) {
		imageError = { ...imageError, [id]: true };
	}

	function goToBayar() {
		showCartModal = false;
		goto('/pos/bayar');
	}

	function showToastNotif(
		message: string,
		type: 'success' | 'error' | 'warning' | 'info' = 'success'
	) {
		showToast(message, type);
	}

	function clearCart() {
		cart.clearCart();
		showCartModal = false;
		showToastNotif('Keranjang dikosongkan', 'success');
	}

	let skeletonCount = $state<number>(POS_SKELETON.TABLET);
	if (browser) {
		if (window.innerWidth < 768) {
			skeletonCount = POS_SKELETON.MOBILE;
		} else if (window.innerWidth >= 1024) {
			skeletonCount = POS_SKELETON.DESKTOP;
		}
	}

	function showErrorNotif(message: string) {
		showToastNotif(message, 'error');
	}

	let showCustomItemModal = $state(false);

	function addCustomItemToCart(item: CartItem) {
		cart.addCustomItem(item);
	}

	function cartItemKey(item: CartItem): string {
		return cart.cartItemKey(item);
	}

	function handleSelectCategoryAll(): void {
		selectedCategory = 'all';
	}
	function handleSelectCategory(id: string | number): void {
		selectedCategory = String(id);
	}
	function handleOpenAddOnModal(product: PosProduct): void {
		sheet.openAddOnModal(product);
	}
	function handleShowCustomItemModal(): void {
		sheet.jumlah = 1;
		showCustomItemModal = true;
	}
	function handleImgErrorId(id: string | number): void {
		handleImgError(String(id));
	}

	return {
		get lowStockIngredients() {
			return lowStockIngredients;
		},
		get strictStockMode() {
			return strictStockMode;
		},
		get selectedCategory() {
			return selectedCategory;
		},
		get showModal() {
			return sheet.showModal;
		},
		set showModal(value) {
			sheet.showModal = value;
		},
		get selectedProduct() {
			return sheet.selectedProduct;
		},
		get selectedPorsi() {
			return sheet.selectedPorsi;
		},
		set selectedPorsi(value) {
			sheet.selectedPorsi = value;
		},
		get selectedAddOns() {
			return sheet.selectedAddOns;
		},
		get selectedSugar() {
			return sheet.selectedSugar;
		},
		set selectedSugar(value) {
			sheet.selectedSugar = value;
		},
		get selectedIce() {
			return sheet.selectedIce;
		},
		set selectedIce(value) {
			sheet.selectedIce = value;
		},
		get jumlah() {
			return sheet.jumlah;
		},
		get selectedNote() {
			return sheet.selectedNote;
		},
		set selectedNote(value) {
			sheet.selectedNote = value;
		},
		get imageError() {
			return imageError;
		},
		get search() {
			return search;
		},
		set search(value) {
			search = value;
		},
		get showCartModal() {
			return showCartModal;
		},
		set showCartModal(value) {
			showCartModal = value;
		},
		get skeletonCount() {
			return skeletonCount;
		},
		get showCustomItemModal() {
			return showCustomItemModal;
		},
		set showCustomItemModal(value) {
			showCustomItemModal = value;
		},
		get categories() {
			return categories;
		},
		get addOns() {
			return addOns;
		},
		get totalItems() {
			return totalItems;
		},
		get totalHarga() {
			return totalHarga;
		},
		get currentItemTotalPrice() {
			return sheet.currentItemTotalPrice;
		},
		get filteredProducts() {
			return filteredProducts;
		},
		pos,
		cart,
		kiosk: kiosk?.session,
		get kioskOffline() {
			return kiosk?.offline() ?? false;
		},
		get canQueueKiosk() {
			return kiosk?.queueReady() ?? false;
		},
		get kioskQueue() {
			return kiosk?.queued();
		},
		get pendingKioskPayment() {
			return pendingKioskPayment;
		},
		sugarOptions,
		iceOptions,
		handleSearchInput,
		openCartModal,
		closeCartModal,
		handleDecCartItem: sheet.handleDecCartItem,
		handleIncCartItem: sheet.handleIncCartItem,
		closeModal: sheet.closeModal,
		toggleAddOn: sheet.toggleAddOn,
		addToCart: sheet.addToCart,
		goToBayar,
		incQty: sheet.incQty,
		decQty: sheet.decQty,
		clearCart,
		addCustomItemToCart,
		cartItemKey,
		handleSelectCategoryAll,
		handleSelectCategory,
		handleOpenAddOnModal,
		handleShowCustomItemModal,
		handleImgErrorId,
		mount,
		destroy
	};
}

export type PosPageState = ReturnType<typeof createPosPageState>;
