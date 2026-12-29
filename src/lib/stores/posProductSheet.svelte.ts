import { isKasirRole } from '$lib/utils/roles';
import type { createPosState, PosProduct, PosAddOn } from '$lib/stores/posState.svelte';
import type { posCart } from '$lib/stores/posCart.svelte';
import { getProductStockAvailability } from '$lib/services/stockAlertService';
import type { getKioskPos } from '$lib/services/kioskPosSession';
import { securityUtils } from '$lib/utils/security';
import { isCustomCartItem } from '$lib/utils/cartPricing';
import { validateNumber, trimInput } from '$lib/utils/validation';
import type { TokoSession } from '$lib/types/store';

const CART_PRICE_CHANGED =
	'Harga item di keranjang berubah. Hapus item lama sebelum menambah lagi.';

/** Pilihan pada lembar produk (porsi, tambahan, gula, es, jumlah) sampai masuk keranjang. */
export function createPosProductSheet(deps: {
	pos: ReturnType<typeof createPosState>;
	cart: typeof posCart;
	kiosk: ReturnType<typeof getKioskPos>;
	products: () => PosProduct[];
	addOns: () => PosAddOn[];
	strictStockMode: () => boolean;
	sesiAktif: () => TokoSession | null;
	currentUserRole: () => string;
	qtyInCart: (productId: string | number) => number;
	showToastNotif: (message: string, type: 'warning') => void;
	showErrorNotif: (message: string) => void;
	closeCartSheet: () => void;
}) {
	const { pos, cart, kiosk, qtyInCart, showToastNotif, showErrorNotif } = deps;

	let showModal = $state(false);
	let selectedProductId = $state<string | number | null>(null);
	const selectedProduct = $derived(
		deps.products().find((product) => String(product.id) === String(selectedProductId)) ?? null
	);
	$effect(() => {
		if (selectedProductId !== null && !selectedProduct) showModal = false;
	});
	let selectedPorsi = $state<'reguler' | 'jumbo'>('reguler');
	$effect(() => {
		if (
			selectedProduct &&
			(selectedProduct.tipe !== 'minuman' ||
				!selectedProduct.harga_jumbo ||
				selectedProduct.harga_jumbo <= 0)
		)
			selectedPorsi = 'reguler';
	});
	let selectedAddOns = $state<Array<string | number>>([]);
	$effect(() => {
		if (!selectedProduct) return;
		const allowed = new Set((selectedProduct.ekstra_ids ?? []).map(String));
		const available = new Set(deps.addOns().map((addOn) => String(addOn.id)));
		const retained = selectedAddOns.filter(
			(id) => allowed.has(String(id)) && available.has(String(id))
		);
		if (retained.length !== selectedAddOns.length) selectedAddOns = retained;
	});
	let selectedSugar = $state('normal');
	let selectedIce = $state('normal');
	$effect(() => {
		if (selectedProduct && selectedProduct.tipe !== 'minuman') {
			selectedSugar = 'normal';
			selectedIce = 'normal';
		}
	});
	let jumlah = $state(1);
	let selectedNote = $state('');

	const currentAddOnsTotal = $derived(
		(deps.addOns() || [])
			.filter((a: PosAddOn) => selectedAddOns.includes(a.id))
			.reduce((acc: number, a: PosAddOn) => acc + (Number(a.harga) || 0), 0)
	);
	const currentBasePrice = $derived(
		selectedPorsi === 'jumbo'
			? (selectedProduct?.harga_jumbo ?? selectedProduct?.harga ?? 0)
			: (selectedProduct?.harga ?? 0)
	);
	const currentItemUnitPrice = $derived(currentBasePrice + currentAddOnsTotal);
	const currentItemTotalPrice = $derived(currentItemUnitPrice * jumlah);

	function openAddOnModal(product: PosProduct): void {
		if (deps.strictStockMode()) {
			const avail = getProductStockAvailability(product, 'reguler', pos.bahanData, pos.resepData);
			if (avail.isOutOfStock) {
				showToastNotif(
					`Stok "${product.nama}" habis (${avail.limitingReason || 'bahan tidak cukup'}). Tidak dapat dimasukkan ke keranjang.`,
					'warning'
				);
				return;
			}
			if (avail.availableStock !== null) {
				const currentTotalInCart = qtyInCart(product.id);
				if (currentTotalInCart >= avail.availableStock) {
					showToastNotif(
						`Stok "${product.nama}" tersisa ${avail.availableStock} porsi dan sudah ada ${currentTotalInCart} di keranjang. Tidak dapat menambah lagi.`,
						'warning'
					);
					return;
				}
			}
		}

		deps.closeCartSheet();
		selectedProductId = product.id;
		selectedPorsi = 'reguler';
		selectedAddOns = [];
		selectedSugar = 'normal';
		selectedIce = 'normal';
		jumlah = 1;
		selectedNote = '';
		showModal = true;
	}

	function closeModal() {
		showModal = false;
	}

	function toggleAddOn(id: string | number): void {
		if (selectedAddOns.includes(id)) {
			selectedAddOns = selectedAddOns.filter((a) => a !== id);
		} else {
			selectedAddOns = [...selectedAddOns, id];
		}
	}

	// Optimized cart operations
	function addToCart() {
		if (pos.isCatalogExpired) {
			showErrorNotif('Katalog POS kedaluwarsa. Hubungkan perangkat lalu muat ulang menu.');
			return;
		}
		// Blokir kasir jika sesi toko belum dibuka
		if (
			kiosk
				? kiosk.session.shiftStatus.state !== 'open'
				: isKasirRole(deps.currentUserRole()) && !deps.sesiAktif()
		) {
			showErrorNotif('Toko belum dibuka. Silakan buka toko terlebih dahulu!');
			return;
		}
		// Validate quantity
		const qtyValidation = validateNumber(jumlah, { required: true, min: 1, max: 99 });
		if (!qtyValidation.isValid) {
			showErrorNotif(qtyValidation.errors.join(', '));
			return;
		}

		// Strict Stock Validation saat memasukkan ke keranjang (Unit & Bahan Resep)
		if (deps.strictStockMode() && selectedProduct) {
			const avail = getProductStockAvailability(
				selectedProduct,
				selectedPorsi,
				pos.bahanData,
				pos.resepData
			);
			if (avail.isOutOfStock) {
				showToastNotif(
					`Stok "${selectedProduct.nama}" habis (${avail.limitingReason || 'bahan tidak cukup'}). Tidak dapat dimasukkan ke keranjang.`,
					'warning'
				);
				showModal = false;
				return;
			}

			if (avail.availableStock !== null) {
				const currentTotalInCart = qtyInCart(selectedProduct!.id);
				if (currentTotalInCart + jumlah > avail.availableStock) {
					showToastNotif(
						`Stok "${selectedProduct.nama}" tidak cukup (tersisa ${avail.availableStock} porsi, sudah ada ${currentTotalInCart} di keranjang).`,
						'warning'
					);
					return;
				}
			}
		}

		// Check rate limiting
		if (!securityUtils.checkFormRateLimit('pos_add_to_cart')) {
			showErrorNotif('Terlalu banyak item ditambahkan. Silakan tunggu sebentar.');
			return;
		}

		const trimmedSugar = trimInput(selectedSugar);
		const trimmedIce = trimInput(selectedIce);

		if (selectedProduct) {
			const addOnsSelected = deps.addOns().filter((a: PosAddOn) => selectedAddOns.includes(a.id));
			const added = cart.addItem(
				selectedProduct,
				addOnsSelected,
				selectedPorsi,
				trimmedSugar,
				trimmedIce,
				jumlah,
				selectedNote
			);
			if (!added) {
				showErrorNotif(CART_PRICE_CHANGED);
				return;
			}

			// Log successful add to cart
			securityUtils.logSecurityEvent('product_added_to_cart', {
				product: selectedProduct.nama,
				porsi: selectedPorsi,
				jumlah,
				totalItems: cart.items.length
			});
		}

		showModal = false;
	}

	function incQty() {
		if (deps.strictStockMode() && selectedProduct) {
			const avail = getProductStockAvailability(
				selectedProduct,
				selectedPorsi,
				pos.bahanData,
				pos.resepData
			);
			if (avail.availableStock !== null) {
				const currentTotalInCart = qtyInCart(selectedProduct!.id);
				if (currentTotalInCart + jumlah + 1 > avail.availableStock) {
					showToastNotif(
						`Maksimal ${Math.max(0, avail.availableStock - currentTotalInCart)} porsi lagi untuk stok yang tersedia.`,
						'warning'
					);
					return;
				}
			}
		}
		if (jumlah < 99) jumlah++;
	}
	function decQty() {
		if (jumlah > 1) jumlah--;
	}

	function handleDecCartItem(idx: number): void {
		const currentItem = cart.items[idx];
		if (!currentItem) return;
		if (currentItem.jumlah <= 1) {
			cart.removeItem(idx);
		} else {
			cart.updateItemQuantity(idx, currentItem.jumlah - 1);
		}
	}
	function handleIncCartItem(idx: number): void {
		const currentItem = cart.items[idx];
		if (!currentItem) return;
		if (!isCustomCartItem(currentItem)) {
			const product = deps
				.products()
				.find((item) => String(item.id) === String(currentItem.product.id));
			const permitted = new Set((product?.ekstra_ids ?? []).map(String));
			const selectedIds = new Set((currentItem.addOns ?? []).map((item) => String(item.id)));
			const selected = deps
				.addOns()
				.filter((item) => selectedIds.has(String(item.id)) && permitted.has(String(item.id)));
			if (!product || !cart.matchesCurrentPrices(idx, product, selected)) {
				showErrorNotif(CART_PRICE_CHANGED);
				return;
			}
		}

		if (deps.strictStockMode()) {
			const avail = getProductStockAvailability(
				currentItem.product,
				currentItem.porsi || 'reguler',
				pos.bahanData,
				pos.resepData
			);
			if (avail.isOutOfStock) {
				showToastNotif(
					`Stok "${currentItem.product.nama}" habis (${avail.limitingReason || 'bahan tidak cukup'}).`,
					'warning'
				);
				return;
			}
			if (avail.availableStock !== null) {
				const currentTotalInCart = qtyInCart(currentItem.product.id);
				if (currentTotalInCart + 1 > avail.availableStock) {
					showToastNotif(
						`Stok "${currentItem.product.nama}" hanya tersisa ${avail.availableStock} porsi. Tidak dapat menambah lagi.`,
						'warning'
					);
					return;
				}
			}
		}

		if (currentItem.jumlah < 99) {
			cart.updateItemQuantity(idx, currentItem.jumlah + 1);
		}
	}

	return {
		handleDecCartItem,
		handleIncCartItem,
		get showModal() {
			return showModal;
		},
		set showModal(value) {
			showModal = value;
		},
		get selectedProduct() {
			return selectedProduct;
		},
		get selectedPorsi() {
			return selectedPorsi;
		},
		set selectedPorsi(value) {
			selectedPorsi = value;
		},
		get selectedAddOns() {
			return selectedAddOns;
		},
		get selectedSugar() {
			return selectedSugar;
		},
		set selectedSugar(value) {
			selectedSugar = value;
		},
		get selectedIce() {
			return selectedIce;
		},
		set selectedIce(value) {
			selectedIce = value;
		},
		get jumlah() {
			return jumlah;
		},
		set jumlah(value) {
			jumlah = value;
		},
		get selectedNote() {
			return selectedNote;
		},
		set selectedNote(value) {
			selectedNote = value;
		},
		get currentItemTotalPrice() {
			return currentItemTotalPrice;
		},
		openAddOnModal,
		closeModal,
		toggleAddOn,
		addToCart,
		incQty,
		decQty
	};
}
