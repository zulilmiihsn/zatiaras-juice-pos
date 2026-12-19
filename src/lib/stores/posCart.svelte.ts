import { browser } from '$app/environment';
import { calculateCartTotal } from '$lib/utils/cartPricing';
import { buildCartItemKey, getCartItemKey, normalizeStoredCartItems } from '$lib/utils/cartKey';
import type { CartItem } from '$lib/types/cart';
import type { PosProduct, PosAddOn } from '$lib/stores/posState.svelte';

interface StoredCartEnvelope {
	schema_version: number;
	branch: string;
	items: CartItem[];
	updated_at: string;
	revision?: string;
}

type CartSnapshot = { items: CartItem[]; revision: string | null; rawCount: number };
const emptyCart = (): CartSnapshot => ({ items: [], revision: null, rawCount: 0 });

function readCart(key: string): CartSnapshot {
	const saved = localStorage.getItem(key);
	if (!saved) return emptyCart();
	const parsed = JSON.parse(saved);
	if (Array.isArray(parsed)) {
		return {
			items: normalizeStoredCartItems(parsed),
			revision: 'legacy',
			rawCount: parsed.length
		};
	}
	if (Array.isArray(parsed?.items)) {
		return {
			items: normalizeStoredCartItems(parsed.items),
			revision: parsed.revision ?? parsed.updated_at ?? 'legacy',
			rawCount: parsed.items.length
		};
	}
	throw new Error('Keranjang tersimpan tidak valid.');
}

function loadCartFromStorage(scopedKey?: string): CartSnapshot {
	if (!browser) return emptyCart();
	try {
		const branch = localStorage.getItem('selectedBranch')?.toLowerCase() || 'samarinda';
		const key = scopedKey ?? `pos_cart_${branch}`;
		const snapshot = readCart(key);
		if (scopedKey || snapshot.revision !== null) return snapshot;
		// Migrasi otomatis dari key warisan global pos_cart: simpan salinan baru dulu baru hapus key lama.
		const legacy = localStorage.getItem('pos_cart');
		if (legacy) {
			const migrated = normalizeStoredCartItems(JSON.parse(legacy));
			if (migrated.length === 0) {
				try {
					localStorage.removeItem('pos_cart');
				} catch {
					// Abaikan bila akses storage dibatasi browser
				}
				return emptyCart();
			}
			try {
				localStorage.setItem(
					key,
					JSON.stringify({
						schema_version: 2,
						branch,
						items: migrated,
						updated_at: new Date().toISOString()
					})
				);
				localStorage.removeItem('pos_cart');
				return readCart(key);
			} catch {
				// Penyimpanan penuh: pertahankan pos_cart lama agar reload berikutnya tetap memuat draf.
			}
			return { items: migrated, revision: 'legacy', rawCount: migrated.length };
		}
	} catch (error) {
		// Local cart is best-effort when storage is blocked/corrupt; start empty and keep POS usable.
		console.warn('[pos-cart] Could not restore local cart', error);
	}
	return emptyCart();
}

export function hasScopedCart(scopedKey: string): boolean {
	return readCart(scopedKey).items.length > 0;
}

export function matchesStoredCart(scopedKey: string, items: CartItem[], revision: string | null) {
	const saved = readCart(scopedKey);
	const normalized = normalizeStoredCartItems(items);
	return (
		revision !== null &&
		saved.revision === revision &&
		items.length > 0 &&
		saved.rawCount === saved.items.length &&
		normalized.length === items.length &&
		JSON.stringify(saved.items) === JSON.stringify(normalized)
	);
}

export function storedCartRevision(scopedKey: string) {
	return readCart(scopedKey).revision;
}

export function createPosCart(scopedKey?: string) {
	const initial = loadCartFromStorage(scopedKey);
	let cart = $state<CartItem[]>(initial.items);
	let revision = initial.revision;

	function saveToStorage(items: CartItem[]) {
		if (!browser) return;
		try {
			const branch = localStorage.getItem('selectedBranch')?.toLowerCase() || 'samarinda';
			const key = scopedKey ?? `pos_cart_${branch}`;
			const envelope: StoredCartEnvelope = {
				schema_version: 2,
				branch,
				items,
				updated_at: new Date().toISOString()
			};
			if (scopedKey) envelope.revision = crypto.randomUUID();
			localStorage.setItem(key, JSON.stringify(envelope));
			revision = envelope.revision ?? envelope.updated_at;
		} catch {
			// Do not authorize checkout against a previous revision after a failed save.
			revision = null;
		}
	}

	// Derived calculations otomatis (Svelte 5 Runes)
	const cartTotal = $derived(calculateCartTotal(cart));
	const totalItems = $derived(cartTotal.items);
	const totalHarga = $derived(cartTotal.total);

	function calculateItemKey(
		productId: string | number,
		addOnIds: Array<string | number>,
		porsi: string,
		sugar: string,
		ice: string,
		note: string
	): string {
		return buildCartItemKey({
			productId,
			porsi,
			addOnIds,
			gula: sugar,
			es: ice,
			catatan: note
		});
	}

	function cartItemKey(item: CartItem): string {
		return getCartItemKey(item);
	}

	function matchesCurrentPrices(
		index: number,
		product: PosProduct,
		addOnsSelected: PosAddOn[]
	): boolean {
		const existing = cart[index];
		if (!existing) return false;
		if (
			existing.porsi === 'jumbo' &&
			(!existing.product.harga_jumbo ||
				existing.product.harga_jumbo <= 0 ||
				!product.harga_jumbo ||
				product.harga_jumbo <= 0)
		)
			return false;
		const basePrice = (item: { harga?: number | null; harga_jumbo?: number | null }) =>
			existing.porsi === 'jumbo' ? (item.harga_jumbo ?? item.harga) : item.harga;
		const oldAddOns = existing.addOns ?? [];
		return (
			basePrice(existing.product) === basePrice(product) &&
			oldAddOns.length === addOnsSelected.length &&
			oldAddOns.every((old) =>
				addOnsSelected.some(
					(addOn) => String(old.id) === String(addOn.id) && old.harga === addOn.harga
				)
			)
		);
	}

	function addItem(
		product: PosProduct,
		addOnsSelected: PosAddOn[],
		porsi: 'reguler' | 'jumbo',
		sugar: string,
		ice: string,
		quantity: number,
		note: string
	): boolean {
		if (porsi === 'jumbo' && (!product.harga_jumbo || product.harga_jumbo <= 0)) return false;
		const addOnIds = addOnsSelected.map((a) => a.id);
		const targetKey = calculateItemKey(product.id, addOnIds, porsi, sugar, ice, note);

		const existingIdx = cart.findIndex((item) => getCartItemKey(item) === targetKey);

		if (existingIdx !== -1) {
			if (!matchesCurrentPrices(existingIdx, product, addOnsSelected)) return false;
			cart = cart.map((item, idx) =>
				idx === existingIdx ? { ...item, jumlah: item.jumlah + quantity } : item
			);
		} else {
			cart = [
				...cart,
				{
					product,
					addOns: addOnsSelected,
					porsi,
					gula: sugar,
					es: ice,
					jumlah: quantity,
					catatan: note.trim()
				}
			];
		}
		saveToStorage(cart);
		return true;
	}

	function addCustomItem(item: CartItem): void {
		cart = [...cart, item];
		saveToStorage(cart);
	}

	function removeItem(index: number): void {
		cart = cart.filter((_, i) => i !== index);
		saveToStorage(cart);
	}

	function clearCart(): void {
		cart = [];
		saveToStorage(cart);
	}

	function reloadFromStorage(): void {
		if (!browser) return;
		const saved = loadCartFromStorage(scopedKey);
		cart = saved.items;
		revision = saved.revision;
	}

	function updateItemQuantity(index: number, quantity: number): void {
		if (quantity <= 0) {
			removeItem(index);
			return;
		}
		cart = cart.map((item, idx) => (idx === index ? { ...item, jumlah: quantity } : item));
		saveToStorage(cart);
	}

	return {
		get items() {
			return cart;
		},
		set items(val: CartItem[]) {
			cart = val;
			saveToStorage(cart);
		},
		get revision() {
			return revision;
		},
		get cartTotal() {
			return cartTotal;
		},
		get totalItems() {
			return totalItems;
		},
		get totalHarga() {
			return totalHarga;
		},
		addItem,
		matchesCurrentPrices,
		addCustomItem,
		updateItemQuantity,
		removeItem,
		clearCart,
		reloadFromStorage,
		cartItemKey,
		calculateItemKey
	};
}

export const posCart = createPosCart();
